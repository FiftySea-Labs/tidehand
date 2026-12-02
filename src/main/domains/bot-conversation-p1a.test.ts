import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type ControlActionRecord, type Data, type Item, type Models, type Run } from '../../shared/host';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import type { AsyncBotTaskRecord } from './bot-collab-tools';
import type { Message, Session } from './bots';
import { createDomains } from './index';

function makeHarness(execute?: Models['execute']) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bot-conv-p1a-'));
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  let handler: Models['execute'] = execute ?? (async () => ({ text: 'ok' }));
  const models: Models = {
    handlers: {},
    execute: (execution) => handler(execution),
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    dir,
    wsDir,
    store,
    aclStore,
    runtime,
    domains,
    setModel(next: Models['execute']) {
      handler = next;
    },
    async waitRun(runId: string): Promise<Run> {
      return runtime.runs.wait(runId);
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// P1-1: Global User Profile (<=2KB, ACL-isolated, Undo) & Event-Driven Memory Review
// ---------------------------------------------------------------------------

test('P1-1: global user profile enforces 2KB cap, injects into owner 1:1 only, and blocks group/non-owner', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Profile Bot',
      role: 'Uses owner profile.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    // Reject secrets and >2KB payloads.
    assert.throws(
      () => h.domains.handlers['profile.save']({ text: 'My token is sk-1234567890abcdefghij' }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN',
    );
    assert.throws(
      () => h.domains.handlers['profile.save']({ text: 'A'.repeat(2100) }),
      (err: unknown) => err instanceof HostError && err.code === 'USER_PROFILE_BUDGET_EXCEEDED',
    );

    const saved = h.domains.handlers['profile.save']({
      text: 'Prefers concise Chinese answers and TypeScript strict mode.',
    }) as { version: number; text: string };
    assert.equal(saved.version, 1);

    let ownerSystem = '';
    h.setModel(async (execution) => {
      ownerSystem = execution.prepared.messages[0]?.content ?? '';
      return { text: 'ok' };
    });
    const ownerSent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-prof-owner',
      text: 'Hello',
    }) as { sessionId: string; runId: string };
    await h.waitRun(ownerSent.runId);
    assert.ok(ownerSystem.includes('Global user profile:'));
    assert.ok(ownerSystem.includes('TypeScript strict mode'));

    // External IM group chat must NEVER receive owner global user profile.
    let groupSystem = '';
    h.setModel(async (execution) => {
      groupSystem = execution.prepared.messages[0]?.content ?? '';
      return { text: 'ok' };
    });
    const groupSent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: ownerSent.sessionId,
      requestId: 'req-prof-group',
      text: 'Hello group',
      origin: { kind: 'channel', provider: 'telegram', chatType: 'group', chatId: '-1001' },
    }) as { runId: string };
    await h.waitRun(groupSent.runId);
    assert.equal(groupSystem.includes('Global user profile:'), false);

    // Non-owner remote member must NEVER receive owner global user profile.
    const family = h.aclStore.savePrincipal({ displayName: 'Guest', preset: 'family' });
    let guestSystem = '';
    h.setModel(async (execution) => {
      guestSystem = execution.prepared.messages[0]?.content ?? '';
      return { text: 'ok' };
    });
    const guestSession = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Guest Chat',
      origin: { principalId: family.id },
    }) as { id: string };
    const guestSent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: guestSession.id,
      requestId: 'req-prof-guest',
      text: 'Hi',
      origin: { principalId: family.id },
    }) as { runId: string };
    await h.waitRun(guestSent.runId);
    assert.equal(guestSystem.includes('Global user profile:'), false);
  } finally {
    await h.cleanup();
  }
});

test('P1-1: event-driven memory review auto-covers chat sessions and marks manual memory.save as userEdited', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Review Bot',
      role: 'Reviews memories.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    // Manual memory.save marks userEdited = true.
    const manualMem = h.domains.handlers['memory.save']({
      botId: bot.id,
      text: 'Never rewrite my manually tuned rule.',
    }) as { id: string; userEdited?: boolean };
    assert.equal(manualMem.userEdited, true);

    // Enable review settings with autoAllChatSessions=true and empty sessionIds (no manual selection needed).
    const reviewSettings = h.domains.handlers['memory.saveReviewSettings']({
      botId: bot.id,
      enabled: true,
      autoAllChatSessions: true,
      eventDriven: true,
      sessionIds: [],
      hour: 20,
      minute: 0,
      timezone: 'UTC',
    }) as { enabled: boolean; sessionIds: string[]; autoAllChatSessions: boolean };
    assert.equal(reviewSettings.enabled, true);
    assert.equal(reviewSettings.sessionIds.length, 0);
    assert.equal(reviewSettings.autoAllChatSessions, true);

    // Run 3 normal chat turns.
    const session = h.domains.handlers['conversations.create']({ botId: bot.id, title: 'Chat' }) as { id: string };
    for (let i = 1; i <= 3; i++) {
      const sent = h.domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: `req-rev-${i}`,
        text: `Turn ${i}: I prefer structured bullet summaries.`,
      }) as { runId: string };
      await h.waitRun(sent.runId);
    }

    const backlog = h.domains.handlers['memory.evaluateBacklog']({ botId: bot.id }) as {
      humanMessageDelta: number;
    };
    assert.equal(backlog.humanMessageDelta, 3);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P1-2: KV Cache-friendly <turn-context> delta & contextFingerprint slimming
// ---------------------------------------------------------------------------

test('P1-2: memory and roster changes keep contextFingerprint stable and sync via <turn-context> delta', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Cache Bot',
      role: 'Tests prompt cache stability.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({ botId: bot.id, title: 'KV Cache' }) as { id: string };

    const fingerprints: string[] = [];
    const userTurns: string[] = [];
    h.setModel(async (execution) => {
      fingerprints.push(String(execution.prepared.contextFingerprint ?? ''));
      userTurns.push(execution.prepared.messages.at(-1)?.content ?? '');
      return { text: 'ack' };
    });

    // Turn 1 sets syncWatermark.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-kv-1',
      text: 'First turn',
    }) as { runId: string };
    await h.waitRun(t1.runId);

    // Mutate memory AND add a peer BOT to change workspace roster.
    h.domains.handlers['memory.save']({ botId: bot.id, text: 'Always include unit tests.' });
    h.domains.handlers['bots.save']({ name: 'New Peer Bot', role: 'Helps with docs.', summary: 'Docs helper' });

    // Turn 2 must keep the EXACT same contextFingerprint and inject changes in <turn-context>.
    const t2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-kv-2',
      text: 'Second turn',
    }) as { runId: string };
    await h.waitRun(t2.runId);

    assert.equal(fingerprints[0], fingerprints[1], 'contextFingerprint must stay stable across memory/roster changes');
    assert.equal(userTurns[0]!.includes('<turn-context>'), false);
    assert.ok(userTurns[1]!.includes('<turn-context>'));
    assert.ok(userTurns[1]!.includes('Always include unit tests.'));
    assert.ok(userTurns[1]!.includes('New Peer Bot'));
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P1-3: Same-BOT side threads, session_start_new/session_manage, schedule digests
// ---------------------------------------------------------------------------

test('P1-3: start_side_task runs parallel same-BOT side threads, wakes parent, enforces limit=4 and blocks nesting', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Solo Specialist',
      role: 'Runs parallel research.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let sideTaskId = '';
    let sideChildRunId = '';
    let nestedError = '';

    h.setModel(async (execution) => {
      if (execution.run.request.origin?.sideThread === true) {
        try {
          await execution.callTool('att-nest', 'c-nest', 'tool_call', {
            name: 'start_side_task',
            arguments: { request: 'Nested attempt' },
          });
        } catch (err) {
          nestedError = err instanceof HostError ? err.code : String(err);
        }
        return { text: 'Side thread finished deep analysis.' };
      }
      if (execution.run.request.origin?.delegationWakeup === true) {
        return { text: 'Synthesized side thread outcome for user.' };
      }
      const res = (await execution.callTool('att-side', 'c-side-1', 'tool_call', {
        name: 'start_side_task',
        arguments: { title: 'Deep Audit', request: 'Audit module A' },
      })) as { taskId: string; childRunId: string; isSideTask: boolean };
      sideTaskId = res.taskId;
      sideChildRunId = res.childRunId;
      assert.equal(res.isSideTask, true);
      return { text: 'Launched side thread.' };
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-side-1',
      text: 'Audit module A in background',
    }) as { sessionId: string; runId: string };
    await h.waitRun(sent.runId);
    await h.waitRun(sideChildRunId);

    assert.equal(nestedError, 'TOOL_NOT_AVAILABLE');
    const rec = h.store.get<AsyncBotTaskRecord>('async_bot_tasks', sideTaskId);
    assert.equal(rec?.isSideTask, true);
    assert.ok(rec?.wakeupRunId);
    const wakeDone = await h.waitRun(rec!.wakeupRunId!);
    assert.equal(wakeDone.status, 'succeeded');

    const page = h.domains.handlers['conversations.page']({
      botId: bot.id,
      sessionId: sent.sessionId,
      limit: 20,
    }) as { items: Message[] };
    assert.ok(page.items.some((m) => m.role === 'assistant' && m.text.includes('Synthesized side thread outcome')));

    // Verify per-conversation active side thread limit (max 4).
    const releaseChildren: Array<() => void> = [];
    let fifthError = '';
    h.setModel(async (execution) => {
      if (execution.run.request.origin?.sideThread === true) {
        await new Promise<void>((resolve) => releaseChildren.push(resolve));
        return { text: 'held side thread done' };
      }
      if (execution.run.request.origin?.delegationWakeup === true) return { text: 'ok' };
      for (let i = 1; i <= 4; i++) {
        await execution.callTool('att-cap', `c-cap-${i}`, 'tool_call', {
          name: 'start_side_task',
          arguments: { title: `Side ${i}`, request: `Work ${i}`, notifyOnComplete: false },
        });
      }
      try {
        await execution.callTool('att-cap', 'c-cap-5', 'tool_call', {
          name: 'start_side_task',
          arguments: { title: 'Side 5', request: 'Overflow', notifyOnComplete: false },
        });
      } catch (err) {
        fifthError = err instanceof HostError ? err.code : String(err);
      }
      return { text: 'launched 4 side threads' };
    });
    const capTurn = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-side-cap',
      text: 'Spawn 5 side threads',
    }) as { runId: string };
    await h.waitRun(capTurn.runId);
    for (const release of releaseChildren) release();
    assert.equal(fifthError, 'SIDE_THREAD_LIMIT_EXCEEDED');
  } finally {
    await h.cleanup();
  }
});

test('P1-3: session_start_new/session_manage support Undo and standalone schedule digests flow back to main chat once', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Organizer Bot',
      role: 'Manages sessions and schedules.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let newSessionId = '';
    let newSessionActionId = '';
    let renameActionId = '';
    let listedCount = 0;

    h.setModel(async (execution) => {
      const created = (await execution.callTool('att-s1', 'c-new', 'tool_call', {
        name: 'session_start_new',
        arguments: {
          title: 'Q1 Roadmap',
          handoffSummary: 'Carried over key Q4 findings.',
        },
      })) as { sessionId: string; controlActionId: string; handoffInjected: boolean };
      newSessionId = created.sessionId;
      newSessionActionId = created.controlActionId;
      assert.equal(created.handoffInjected, true);

      const renamed = (await execution.callTool('att-s1', 'c-ren', 'tool_call', {
        name: 'session_manage',
        arguments: { action: 'rename', sessionId: newSessionId, title: 'Q1 Roadmap v2' },
      })) as { title: string; controlActionId: string };
      assert.equal(renamed.title, 'Q1 Roadmap v2');
      renameActionId = renamed.controlActionId;

      const listed = (await execution.callTool('att-s1', 'c-list', 'tool_call', {
        name: 'session_manage',
        arguments: { action: 'list' },
      })) as { count: number };
      listedCount = listed.count;
      return { text: 'Created and renamed new session.' };
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-sess-1',
      text: 'Start a fresh Q1 Roadmap thread',
    }) as { sessionId: string; runId: string };
    await h.waitRun(sent.runId);
    assert.ok(listedCount >= 2);

    // Undo rename restores original title.
    h.domains.handlers['controlActions.undo']({ actionId: renameActionId });
    assert.equal(h.store.get<Session>('bot_sessions', newSessionId)?.title, 'Q1 Roadmap');
    assert.ok(newSessionActionId);

    // Run a standalone scheduled session -> digest flows into main chat on next turn, then is consumed.
    const sched = { id: 'sched-morning', version: 1 };
    h.store.put('schedules', { id: sched.id, version: sched.version, enabled: true });
    const schedSessionId = h.domains.ensureSession(bot.id, 'schedule', sched.id, 'Morning Digest');
    h.setModel(async () => ({ text: 'All 4 services healthy; p99 latency 42ms.' }));
    const schedRun = h.runtime.runs.start({
      requestId: 'req-sched-dig-1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: schedSessionId },
      input: { instruction: 'Check morning health' },
      origin: { scheduleId: sched.id, scheduleVersion: sched.version },
    });
    const schedDone = await h.waitRun(schedRun.id);
    assert.equal(schedDone.status, 'succeeded');

    const capturedTurns: string[] = [];
    h.setModel(async (execution) => {
      capturedTurns.push(execution.prepared.messages.at(-1)?.content ?? '');
      return { text: 'Got it.' };
    });

    const chatAfterSched = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-after-sched-1',
      text: 'How were the services this morning?',
    }) as { runId: string };
    await h.waitRun(chatAfterSched.runId);
    assert.ok(capturedTurns[0]!.includes('Recent standalone schedule updates'));
    assert.ok(capturedTurns[0]!.includes('All 4 services healthy'));

    // Next turn must NOT repeat already-consumed digest.
    const chatAfterSched2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-after-sched-2',
      text: 'Thanks!',
    }) as { runId: string };
    await h.waitRun(chatAfterSched2.runId);
    assert.equal(capturedTurns[1]!.includes('All 4 services healthy'), false);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// P1-4: Self-control diagnostics/usage/quota/user_profile + autoCompactThreshold + Plan Mode
// ---------------------------------------------------------------------------

test('P1-4: app_settings_discover serves diagnostics/usage/quota/user_profile, bot tuning supports Undo, and Plan Mode blocks writes', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Control Bot',
      role: 'Inspects diagnostics and plans safely.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let diagRes: Data = {};
    let usageRes: Data = {};
    let quotaRes: Data = {};
    let profileUpdateRes: Data = {};
    let botUpdateRes: Data = {};

    h.setModel(async (execution) => {
      diagRes = (await execution.callTool('att-d', 'c-diag', 'tool_call', {
        name: 'app_settings_discover',
        arguments: { section: 'diagnostics' },
      })) as Data;
      usageRes = (await execution.callTool('att-d', 'c-usage', 'tool_call', {
        name: 'app_settings_discover',
        arguments: { section: 'usage' },
      })) as Data;
      quotaRes = (await execution.callTool('att-d', 'c-quota', 'tool_call', {
        name: 'app_settings_discover',
        arguments: { section: 'quota' },
      })) as Data;
      profileUpdateRes = (await execution.callTool('att-d', 'c-prof', 'tool_call', {
        name: 'app_settings_update',
        arguments: { section: 'user_profile', patch: { text: 'Likes terse engineering notes.' } },
      })) as Data;
      botUpdateRes = (await execution.callTool('att-d', 'c-bot', 'tool_call', {
        name: 'app_settings_update',
        arguments: { section: 'bot', patch: { autoCompactThreshold: 0.7 } },
      })) as Data;
      return { text: 'Checked diagnostics and updated settings.' };
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p14-1',
      text: 'Check diagnostics and set auto-compact to 0.7',
    }) as { sessionId: string; runId: string };
    await h.waitRun(sent.runId);

    assert.equal(diagRes.section, 'diagnostics');
    assert.equal(usageRes.section, 'usage');
    assert.equal(quotaRes.section, 'quota');
    assert.equal(profileUpdateRes.ok, true);
    assert.equal((botUpdateRes.current as Data).autoCompactThreshold, 0.7);

    // Undo user_profile update and bot threshold update cleanly.
    h.domains.handlers['controlActions.undo']({ actionId: String(profileUpdateRes.controlActionId) });
    assert.equal((h.domains.handlers['profile.get']({}) as { text: string }).text, '');
    h.domains.handlers['controlActions.undo']({ actionId: String(botUpdateRes.controlActionId) });
    assert.equal(
      h.store.get<Item & { autoCompactThreshold?: number }>('bots', bot.id)?.autoCompactThreshold,
      undefined,
    );

    const actions = h.domains.handlers['controlActions.list']({
      botId: bot.id,
      runId: sent.runId,
    }) as ControlActionRecord[];
    assert.ok(actions.some((a) => a.kind === 'user_profile_update' && a.undone));

    // Enable Plan Mode on session -> write tools blocked with PLAN_MODE_READ_ONLY, read tools succeed.
    h.domains.handlers['conversations.setPlanMode']({
      botId: bot.id,
      sessionId: sent.sessionId,
      enabled: true,
    });

    let writeErrCode = '';
    let memErrCode = '';
    let listOk = false;
    let planSystem = '';

    h.setModel(async (execution) => {
      planSystem = execution.prepared.messages[0]?.content ?? '';
      try {
        await execution.callTool('att-p', 'c-pw', 'write_file', { path: 'plan.txt', content: 'blocked' });
      } catch (err) {
        writeErrCode = err instanceof HostError ? err.code : String(err);
      }
      try {
        await execution.callTool('att-p', 'c-pm', 'propose_memory', { text: 'Blocked in plan mode.' });
      } catch (err) {
        memErrCode = err instanceof HostError ? err.code : String(err);
      }
      const files = (await execution.callTool('att-p', 'c-pr', 'list_files', {})) as Data;
      listOk = Array.isArray(files.entries);
      return { text: 'Here is my read-only plan.' };
    });

    const planSent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-p14-plan',
      text: 'Plan the refactor without touching files',
    }) as { runId: string };
    await h.waitRun(planSent.runId);
    assert.ok(planSystem.includes('[Plan Mode Active:'));
    assert.equal(writeErrCode, 'PLAN_MODE_READ_ONLY');
    assert.equal(memErrCode, 'PLAN_MODE_READ_ONLY');
    assert.equal(listOk, true);

    // Disable Plan Mode -> write_file works immediately.
    h.domains.handlers['conversations.setPlanMode']({
      botId: bot.id,
      sessionId: sent.sessionId,
      enabled: false,
    });
    let writeSucceeded = false;
    h.setModel(async (execution) => {
      const res = (await execution.callTool('att-p2', 'c-pw2', 'write_file', {
        path: 'plan.txt',
        content: 'allowed now',
      })) as Data;
      writeSucceeded = Boolean(res.path);
      return { text: 'Written.' };
    });
    const afterPlan = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-p14-after-plan',
      text: 'Now write plan.txt',
    }) as { runId: string };
    await h.waitRun(afterPlan.runId);
    assert.equal(writeSucceeded, true);
  } finally {
    await h.cleanup();
  }
});

test('CR regression: blocks non-owner IM DM profile leak, user_profile secrets, userEdited overwrite, and supports review cadence Undo & profile clear delta', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Security Bot',
      role: 'Enforces strict owner boundaries.',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    // Seed owner global profile + a user-edited memory.
    const prof = h.domains.handlers['profile.save']({ text: 'Owner private preference alpha' }) as { version: number };
    const manualMem = h.domains.handlers['memory.save']({
      botId: bot.id,
      text: 'Manually edited rule: always use bun',
    }) as { id: string; userEdited?: boolean };
    assert.equal(manualMem.userEdited, true);

    // 1. External IM non-owner DM (`isOwner: false`, no principalId) must NOT see global profile or write settings.
    let guestDmSystem = '';
    let guestSettingsErr = '';
    h.setModel(async (execution) => {
      guestDmSystem = execution.prepared.messages[0]?.content ?? '';
      try {
        await execution.callTool('att-g', 'c-gs', 'app_settings_update', {
          section: 'user_profile',
          patch: { text: 'hijacked' },
        });
      } catch (err) {
        guestSettingsErr = err instanceof HostError ? err.code : String(err);
      }
      return { text: 'guest dm reply' };
    });
    const guestDm = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-cr-guest-dm',
      text: 'Hello from allowedUsers guest DM',
      origin: { kind: 'channel', platform: 'telegram', chatType: 'dm', isOwner: false, externalChat: true },
    }) as { runId: string };
    await h.waitRun(guestDm.runId);
    assert.equal(guestDmSystem.includes('Owner private preference alpha'), false);
    assert.equal(guestSettingsErr, 'SETTINGS_OWNER_REQUIRED');

    // 2. Owner 1:1: app_settings_update(user_profile) blocks secrets; propose_memory on userEdited forces pending;
    //    bot memoryReviewEnabled/memoryReviewCadence persists and supports Undo.
    let secretErr = '';
    let memProposalRes: Data = {};
    let reviewActionId = '';
    h.setModel(async (execution) => {
      try {
        await execution.callTool('att-o1', 'c-sec', 'app_settings_update', {
          section: 'user_profile',
          patch: { text: 'Use key sk-1234567890abcdefghijklmnop' },
        });
      } catch (err) {
        secretErr = err instanceof HostError ? err.code : String(err);
      }
      memProposalRes = (await execution.callTool('att-o1', 'c-mem', 'propose_memory', {
        targetMemoryId: manualMem.id,
        text: 'AI tried to overwrite user-edited rule',
      })) as Data;
      const revUpdated = (await execution.callTool('att-o1', 'c-rev', 'app_settings_update', {
        section: 'bot',
        patch: { memoryReviewEnabled: true, memoryReviewCadence: 'weekly' },
      })) as { controlActionId: string; current: { memoryReviewEnabled: boolean; memoryReviewCadence: string } };
      assert.equal(revUpdated.current.memoryReviewEnabled, true);
      assert.equal(revUpdated.current.memoryReviewCadence, 'weekly');
      reviewActionId = revUpdated.controlActionId;
      return { text: 'done' };
    });
    const ownerTurn1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-cr-owner-1',
      text: 'Run checks',
    }) as { sessionId: string; runId: string };
    await h.waitRun(ownerTurn1.runId);
    assert.equal(secretErr, 'SETTINGS_SECRET_FIELD_FORBIDDEN');
    assert.equal(memProposalRes.pendingApproval, true);
    assert.equal(memProposalRes.directApplied, undefined);
    // Original user-edited memory must remain untouched.
    const untouched = h.store.get<Item & { text: string }>('memories', manualMem.id);
    assert.equal(untouched?.text, 'Manually edited rule: always use bun');
    // Undo review settings change restores previous state.
    h.domains.handlers['controlActions.undo']({ actionId: reviewActionId });
    const restoredRev = h.store.get<Item & { enabled?: boolean; cadence?: string }>('memory_review_settings', bot.id);
    assert.equal(restoredRev?.enabled, false);
    assert.equal(restoredRev?.cadence, 'daily');

    // 3. Clearing global user profile emits a cleared notice in <turn-context> on the resumed turn.
    h.domains.handlers['profile.save']({ text: '', expectedVersion: prof.version });
    let resumedUserTurn = '';
    h.setModel(async (execution) => {
      resumedUserTurn = execution.prepared.messages.at(-1)?.content ?? '';
      return { text: 'cleared acknowledged' };
    });
    const ownerTurn2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: ownerTurn1.sessionId,
      requestId: 'req-cr-owner-2',
      text: 'Next turn after clearing profile',
    }) as { runId: string };
    await h.waitRun(ownerTurn2.runId);
    assert.ok(resumedUserTurn.includes('Updated global user profile: cleared'));
  } finally {
    await h.cleanup();
  }
});
