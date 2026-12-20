import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type Execution,
  type Item,
  type PreparedRun,
  type Run,
  type RunRequest,
  type Runs,
  type Store,
} from '../../../shared/host';
import { PROJECT_HANDOFF_MAX_BYTES } from '../../../shared/projects';
import { createBots, type Message, type Session } from '../bots';
import { createGroupChats, type GroupMessage, type GroupSession } from '../group-chats';
import { executeReadFile } from '../workspace/read-ops';
import { executeWorkspaceWrite } from '../workspace/write-ops';
import { createProjectsDomain, readProjectManifest } from './index';
import { buildProjectRolloverHandoffSummary } from './lifecycle';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const getTable = (scope: string) => {
    let map = tables.get(scope);
    if (!map) {
      map = new Map();
      tables.set(scope, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(scope: string, id: string) => getTable(scope).get(id) as T | undefined,
    list: <T extends Item>(scope: string) => [...getTable(scope).values()] as T[],
    put: <T extends Item>(scope: string, item: T) => {
      getTable(scope).set(item.id, item);
      return item;
    },
    remove: (scope: string, id: string) => {
      getTable(scope).delete(id);
    },
    transaction: <T>(write: () => T) => write(),
  };
}

function createFakeRuns(store: Store, nowRef: { now: number }): Runs {
  let seq = 0;
  return {
    get: (id: string) => store.get<Run>('runs', id),
    list: () => store.list<Run>('runs'),
    start: (req: RunRequest) => {
      seq += 1;
      const run: Run = {
        id: `run_${seq}`,
        lastSeq: 0,
        request: req,
        status: 'succeeded',
        createdAt: nowRef.now,
        endedAt: nowRef.now,
        text: '',
        steps: [],
      };
      store.put('runs', run);
      return run;
    },
    cancel: (id: string) => {
      const existing = store.get<Run>('runs', id)!;
      const next: Run = { ...existing, status: 'cancelled', endedAt: nowRef.now };
      store.put('runs', next);
      return next;
    },
    respond: () => {
      throw new Error('not implemented');
    },
    onRunChange: () => () => {},
  } as unknown as Runs;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Projects V1-PR 1: Auto-Rollover, referencedRelPaths & <turn-context> Topic Shift', () => {
  it('builds a secret-redacted handoff summary strictly capped at <= 3 KiB UTF-8 (including CJK)', () => {
    const hugeCjk = '英伟达财报跟踪与估值假设分析。'.repeat(400);
    const summary = buildProjectRolloverHandoffSummary({
      projectName: 'Investing',
      previousTitle: 'NVDA Q3 with sk-proj-1234567890abcdefghijklmnop',
      compactionSummary: `Compaction contains ghp_1234567890abcdef1234567890abcdef123456 and ${hugeCjk}`,
      recentTurns: [
        { roleLabel: 'User', text: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig check valuation' },
        { roleLabel: 'Advisor', text: hugeCjk },
      ],
      referencedRelPaths: ['02-Targets/NVDA/thesis.md', '04-Research/q3.pdf'],
    });

    assert.ok(Buffer.byteLength(summary, 'utf8') <= PROJECT_HANDOFF_MAX_BYTES);
    assert.ok(!summary.includes('sk-proj-1234567890abcdefghijklmnop'));
    assert.ok(!summary.includes('ghp_1234567890abcdef1234567890abcdef123456'));
    assert.ok(!summary.includes('eyJhbGciOiJIUzI1NiJ9.payload.sig'));
  });

  it('auto-rolls over BOT project chats on daily_idle and context_threshold, preserves visibility/owner, and honors guards', async () => {
    const dataRoot = makeTempDir('th-roll-data-');
    const projectDir = makeTempDir('th-roll-proj-');
    const store = createMemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const runs = createFakeRuns(store, clock);
    const emptyMemory = () => ({ epoch: 1, items: [], essentialItems: [], searchableCount: 0 });

    const bots = createBots(store, runs, emptyMemory, () => {}, undefined, { dataRoot, now: () => clock.now });
    const bot = bots.handlers['bots.save']({
      name: 'Lead Advisor',
      role: 'Investment research lead',
      workspacePath: projectDir,
    }) as { id: string };

    const projects = createProjectsDomain(store, { dataRoot, now: () => clock.now });
    const project = projects.createProject({
      name: 'Investing',
      rootPath: projectDir,
      leadBotId: bot.id,
    });

    // Seed a shared session owned by a specific principal with 6 turns + compaction + referencedRelPaths.
    const oldSessionId = bots.createChatSession!(bot.id, 'NVDA Deep Dive', {
      ownerPrincipalId: 'member_alice',
      visibility: 'shared',
    });
    const oldSession = store.get<Session>('bot_sessions', oldSessionId)!;
    store.put<Session>('bot_sessions', {
      ...oldSession,
      projectId: project.id,
      referencedRelPaths: ['02-Targets/NVDA/thesis.md'],
    });
    let seq = 1;
    let firstMsgId = '';
    for (let i = 0; i < 6; i += 1) {
      const uid = `u_${i}`;
      if (i === 0) firstMsgId = uid;
      store.put<Message>('messages', {
        id: uid,
        botId: bot.id,
        sessionId: oldSessionId,
        seq: seq++,
        role: 'user',
        text: `Turn ${i} about NVDA with secret sk-ant-1234567890abcdefghijklmno`,
        createdAt: clock.now,
      });
      store.put<Message>('messages', {
        id: `a_${i}`,
        botId: bot.id,
        sessionId: oldSessionId,
        seq: seq++,
        role: 'assistant',
        text: `Analysis ${i} for NVDA`,
        createdAt: clock.now + 1000,
      });
    }
    store.put<Session>('bot_sessions', {
      ...store.get<Session>('bot_sessions', oldSessionId)!,
      nextSeq: seq,
      updatedAt: clock.now + 1000,
    });

    // Advance clock by 9 hours -> triggers daily_idle rollover.
    clock.now += 9 * 60 * 60 * 1000;

    // Guard 1: direct reply (replyToMessageId) MUST NOT roll over.
    const replyRes = bots.submit({
      botId: bot.id,
      sessionId: oldSessionId,
      requestId: 'req-reply',
      text: 'Replying to earlier turn',
      replyToMessageId: firstMsgId,
    }) as { sessionId: string; rolledOverFromSessionId?: string };
    assert.equal(replyRes.sessionId, oldSessionId);
    assert.equal(replyRes.rolledOverFromSessionId, undefined);

    // Guard 2: disableAutoRollover: true MUST NOT roll over.
    const optOutRes = bots.submit({
      botId: bot.id,
      sessionId: oldSessionId,
      requestId: 'req-opt-out',
      text: 'Stay in current session',
      disableAutoRollover: true,
    }) as { sessionId: string; rolledOverFromSessionId?: string };
    assert.equal(optOutRes.sessionId, oldSessionId);
    assert.equal(optOutRes.rolledOverFromSessionId, undefined);

    // Guard 3: active blocking run on session MUST NOT roll over.
    store.put<Run>('runs', {
      id: 'run_blocking',
      lastSeq: 0,
      status: 'running',
      createdAt: clock.now,
      text: '',
      steps: [],
      request: {
        requestId: 'req-blocking',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: oldSessionId },
        input: { text: 'busy' },
      },
    });
    const busyRes = bots.submit({
      botId: bot.id,
      sessionId: oldSessionId,
      requestId: 'req-busy',
      text: 'Queued while active',
    }) as { sessionId: string; rolledOverFromSessionId?: string; queued?: boolean };
    assert.equal(busyRes.sessionId, oldSessionId);
    assert.equal(busyRes.rolledOverFromSessionId, undefined);
    assert.equal(busyRes.queued, true);
    store.put<Run>('runs', { ...store.get<Run>('runs', 'run_blocking')!, status: 'succeeded', endedAt: clock.now });

    // Advance clock another 9 hours so the session is idle again after the guard sends.
    clock.now += 9 * 60 * 60 * 1000;

    // Guard 4: project manifest autoRolloverEnabled: false MUST NOT roll over.
    projects.updateProject({ projectId: project.id, autoRolloverEnabled: false });
    assert.equal(readProjectManifest(projectDir).data?.autoRolloverEnabled, false);
    const disabledRes = bots.submit({
      botId: bot.id,
      sessionId: oldSessionId,
      requestId: 'req-disabled-manifest',
      text: 'Should not roll over when disabled',
    }) as { sessionId: string; rolledOverFromSessionId?: string };
    assert.equal(disabledRes.sessionId, oldSessionId);
    assert.equal(disabledRes.rolledOverFromSessionId, undefined);

    // Re-enable autoRolloverEnabled and advance 9h -> MUST roll over cleanly!
    projects.updateProject({ projectId: project.id, autoRolloverEnabled: true });
    clock.now += 9 * 60 * 60 * 1000;

    const rolledRes = bots.submit({
      botId: bot.id,
      sessionId: oldSessionId,
      requestId: 'req-rollover-1',
      text: 'Morning check-in on NVDA',
    }) as { sessionId: string; runId: string; rolledOverFromSessionId?: string; rolloverReason?: string };
    assert.notEqual(rolledRes.sessionId, oldSessionId);
    assert.equal(rolledRes.rolledOverFromSessionId, oldSessionId);
    assert.equal(rolledRes.rolloverReason, 'daily_idle');

    // Idempotent replay with same requestId returns exact same rollover metadata without creating another session.
    const replayRes = bots.submit({
      botId: bot.id,
      sessionId: oldSessionId,
      requestId: 'req-rollover-1',
      text: 'Morning check-in on NVDA',
    }) as { sessionId: string; rolledOverFromSessionId?: string; rolloverReason?: string };
    assert.equal(replayRes.sessionId, rolledRes.sessionId);
    assert.equal(replayRes.rolledOverFromSessionId, oldSessionId);
    assert.equal(replayRes.rolloverReason, 'daily_idle');

    // Verify new session preserves projectId, ownerPrincipalId, visibility, rolloverFromSessionId, and redacted handoffSummary.
    const newSession = store.get<Session>('bot_sessions', rolledRes.sessionId)!;
    assert.equal(newSession.projectId, project.id);
    assert.equal(newSession.ownerPrincipalId, 'member_alice');
    assert.equal(newSession.visibility, 'shared');
    assert.equal(newSession.rolloverFromSessionId, oldSessionId);
    assert.ok(
      newSession.handoffSummary && Buffer.byteLength(newSession.handoffSummary, 'utf8') <= PROJECT_HANDOFF_MAX_BYTES,
    );
    assert.ok(!newSession.handoffSummary.includes('sk-ant-1234567890abcdefghijklmno'));

    // Verify handoff message exists and bots.prepare injects it into system context.
    const newMsgs = bots.sessionMessages(bot.id, rolledRes.sessionId);
    assert.ok(newMsgs.some((m) => m.kind === 'handoff'));
    const prepared = await bots.prepare(store.get<Run>('runs', rolledRes.runId)!);
    const systemText = prepared.messages[0]?.content ?? '';
    assert.ok(systemText.includes('Handoff context from previous conversation:'));
    assert.ok(systemText.includes('02-Targets/NVDA/thesis.md'));

    // Context threshold rollover (>= 75% of window): seed a settled run with high inputTokens on the new session.
    store.put<Run>('runs', {
      id: 'run_high_ctx',
      lastSeq: 0,
      status: 'succeeded',
      createdAt: clock.now + 10,
      endedAt: clock.now + 20,
      text: 'ok',
      steps: [],
      usage: { inputTokens: 180_000, outputTokens: 20_000 },
      request: {
        requestId: 'req-high-ctx',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: rolledRes.sessionId },
        input: { text: 'big context' },
      },
    });
    const ctxRolled = bots.submit({
      botId: bot.id,
      sessionId: rolledRes.sessionId,
      requestId: 'req-rollover-ctx',
      text: 'Next prompt over context threshold',
    }) as { sessionId: string; rolledOverFromSessionId?: string; rolloverReason?: string };
    assert.notEqual(ctxRolled.sessionId, rolledRes.sessionId);
    assert.equal(ctxRolled.rolledOverFromSessionId, rolledRes.sessionId);
    assert.equal(ctxRolled.rolloverReason, 'context_threshold');
  });

  it('auto-rolls over Group Chat project sessions and injects handoffNotes into group system prompt without transcript duplication', async () => {
    const dataRoot = makeTempDir('th-grp-roll-data-');
    const projectDir = makeTempDir('th-grp-roll-proj-');
    const store = createMemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const runs = createFakeRuns(store, clock);
    const emptyMemory = () => ({ epoch: 1, items: [], essentialItems: [], searchableCount: 0 });

    const bots = createBots(store, runs, emptyMemory, () => {}, undefined, { dataRoot, now: () => clock.now });
    const lead = bots.handlers['bots.save']({ name: 'Lead', role: 'Lead', workspacePath: projectDir }) as {
      id: string;
    };
    const analyst = bots.handlers['bots.save']({ name: 'Analyst', role: 'Analyst', workspacePath: projectDir }) as {
      id: string;
    };
    const groupChats = createGroupChats(store, runs, emptyMemory, undefined, { now: () => clock.now });
    const createdGroup = groupChats.handlers['groupChats.save']({
      name: 'IC Room',
      memberBotIds: [lead.id, analyst.id],
      leadBotId: lead.id,
    }) as { id: string };

    const projects = createProjectsDomain(store, { dataRoot, now: () => clock.now });
    const project = projects.createProject({
      name: 'Investing',
      rootPath: projectDir,
      leadBotId: lead.id,
      memberBotIds: [analyst.id],
      groupChatIds: [createdGroup.id],
    });

    const firstSend = groupChats.handlers['groupChats.send']({
      groupChatId: createdGroup.id,
      requestId: 'g-req-0',
      text: 'Initial topic',
    }) as { groupSessionId: string };
    const oldGroupSessionId = firstSend.groupSessionId;
    const oldSess = store.get<GroupSession>('group_sessions', oldGroupSessionId)!;
    store.put<GroupSession>('group_sessions', {
      ...oldSess,
      projectId: project.id,
      ownerPrincipalId: 'member_bob',
      visibility: 'private',
      referencedRelPaths: ['02-Targets/NVDA/model.csv'],
    });
    for (let i = 1; i <= 6; i += 1) {
      store.put<GroupMessage>('group_messages', {
        id: `gm_${i}`,
        groupChatId: createdGroup.id,
        groupSessionId: oldGroupSessionId,
        seq: i + 1,
        sender: { kind: 'user', displayName: 'Bob' },
        text: `Group message ${i}`,
        createdAt: clock.now,
      });
    }
    store.put<GroupSession>('group_sessions', {
      ...store.get<GroupSession>('group_sessions', oldGroupSessionId)!,
      nextSeq: 8,
    });

    clock.now += 10 * 60 * 60 * 1000;
    const rolled = groupChats.handlers['groupChats.send']({
      groupChatId: createdGroup.id,
      groupSessionId: oldGroupSessionId,
      requestId: 'g-req-roll',
      text: 'Next morning IC review',
    }) as {
      groupSessionId: string;
      sessionId: string;
      runIds: string[];
      rolledOverFromSessionId?: string;
      rolloverReason?: string;
    };

    assert.notEqual(rolled.groupSessionId, oldGroupSessionId);
    assert.equal(rolled.sessionId, rolled.groupSessionId);
    assert.equal(rolled.rolledOverFromSessionId, oldGroupSessionId);
    assert.equal(rolled.rolloverReason, 'daily_idle');

    const newSess = store.get<GroupSession>('group_sessions', rolled.groupSessionId)!;
    assert.equal(newSess.projectId, project.id);
    assert.equal(newSess.ownerPrincipalId, 'member_bob');
    assert.equal(newSess.visibility, 'private');
    assert.equal(newSess.rolloverFromSessionId, oldGroupSessionId);
    assert.ok(newSess.handoffSummary?.includes('02-Targets/NVDA/model.csv'));

    const prepared = await groupChats.prepare(store.get<Run>('runs', rolled.runIds[0]!)!);
    assert.ok(prepared.messages[0]?.content.includes('Handoff context from previous conversation:'));
    assert.ok(!prepared.messages.at(-1)?.content.includes('Continued from previous conversation'));
  });

  it('automatically records project-relative paths into session referencedRelPaths on workspace read/write tools', async () => {
    const dataRoot = makeTempDir('th-ref-data-');
    const projectDir = makeTempDir('th-ref-proj-');
    mkdirSync(join(projectDir, '02-Targets', 'NVDA'), { recursive: true });
    writeFileSync(join(projectDir, '02-Targets', 'NVDA', 'thesis.md'), '# NVDA Thesis\nInitial draft\n', 'utf8');

    const store = createMemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const runs = createFakeRuns(store, clock);
    const emptyMemory = () => ({ epoch: 1, items: [], essentialItems: [], searchableCount: 0 });
    const bots = createBots(store, runs, emptyMemory, () => {}, undefined, { dataRoot, now: () => clock.now });
    const bot = bots.handlers['bots.save']({
      name: 'Researcher',
      role: 'Researcher',
      workspacePath: projectDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const projects = createProjectsDomain(store, { dataRoot, now: () => clock.now });
    const project = projects.createProject({ name: 'Investing', rootPath: projectDir, leadBotId: bot.id });
    const createdSess = bots.handlers['conversations.create']({
      botId: bot.id,
      title: 'Tool Refs',
      projectId: project.id,
    }) as { id: string };
    const sessionId = createdSess.id;

    const run: Run = {
      id: 'run_tools',
      lastSeq: 0,
      status: 'running',
      createdAt: clock.now,
      text: '',
      steps: [],
      request: {
        requestId: 'req-tools',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId },
        input: { text: 'read and update thesis' },
      },
    };
    const execution: Execution = {
      run,
      prepared: {
        messages: [],
        sessionMode: 'resume_owned',
        metadata: { projectId: project.id, workspacePath: projectDir },
      } as unknown as PreparedRun,
      signal: new AbortController().signal,
    } as unknown as Execution;

    await executeReadFile(store, execution, [], { path: '02-Targets/NVDA/thesis.md' }, undefined, dataRoot);
    await executeWorkspaceWrite(
      store,
      execution,
      'write_file',
      { path: '02-Targets/NVDA/notes.md', content: '# Notes\n' },
      () => {},
      async () => {},
      undefined,
      undefined,
      dataRoot,
    );

    const updatedSession = store.get<Session>('bot_sessions', sessionId)!;
    assert.ok(updatedSession.referencedRelPaths?.includes('02-Targets/NVDA/thesis.md'));
    assert.ok(updatedSession.referencedRelPaths?.includes('02-Targets/NVDA/notes.md'));
    assert.equal(updatedSession.projectId, project.id);

    const byFile = projects.handlers['projects.conversations.forFile']({
      projectId: project.id,
      relPath: '02-Targets/NVDA/notes.md',
    }) as { conversations: Array<{ sessionId: string }> };
    assert.ok(byFile.conversations.some((c) => c.sessionId === sessionId));
  });

  it('injects concise cross-topic project note into dynamic <turn-context> without mutating Layer 1/2 system prompts', async () => {
    const dataRoot = makeTempDir('th-nudge-data-');
    const projectDir = makeTempDir('th-nudge-proj-');
    const store = createMemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const runs = createFakeRuns(store, clock);
    const emptyMemory = () => ({ epoch: 1, items: [], essentialItems: [], searchableCount: 0 });
    const bots = createBots(store, runs, emptyMemory, () => {}, undefined, { dataRoot, now: () => clock.now });
    const bot = bots.handlers['bots.save']({ name: 'Lead', role: 'Lead', workspacePath: projectDir }) as { id: string };
    const projects = createProjectsDomain(store, { dataRoot, now: () => clock.now });
    const project = projects.createProject({ name: 'Investing', rootPath: projectDir, leadBotId: bot.id });

    const sessionId = bots.createChatSession!(bot.id, 'NVDA Focus');
    store.put<Session>('bot_sessions', {
      ...store.get<Session>('bot_sessions', sessionId)!,
      projectId: project.id,
      referencedRelPaths: ['02-Targets/NVDA/thesis.md', '02-Targets/NVDA/valuation.md'],
    });
    let seq = 1;
    for (let i = 0; i < 4; i += 1) {
      store.put<Message>('messages', {
        id: `nu_${i}`,
        botId: bot.id,
        sessionId,
        seq: seq++,
        role: 'user',
        text: `NVDA question ${i}`,
        createdAt: clock.now + i * 1000,
      });
      store.put<Message>('messages', {
        id: `na_${i}`,
        botId: bot.id,
        sessionId,
        seq: seq++,
        role: 'assistant',
        text: `NVDA answer ${i}`,
        createdAt: clock.now + i * 1000 + 500,
      });
    }
    store.put<Session>('bot_sessions', { ...store.get<Session>('bot_sessions', sessionId)!, nextSeq: seq });

    clock.now += 20_000;
    const sent = bots.submit({
      botId: bot.id,
      sessionId,
      requestId: 'req-topic-shift',
      text: 'Now look at TSM capex',
      contextRefs: [{ kind: 'file', id: '02-Targets/TSM/capex.md', label: 'capex.md' }],
    }) as { runId: string };

    const prepared = await bots.prepare(store.get<Run>('runs', sent.runId)!);
    const systemMsg = prepared.messages[0]?.content ?? '';
    const userMsg = prepared.messages.at(-1)?.content ?? '';
    assert.ok(userMsg.includes('<turn-context>'));
    assert.ok(userMsg.includes('02-Targets/NVDA'));
    assert.ok(userMsg.includes('02-Targets/TSM/capex.md'));
    assert.ok(!systemMsg.includes('02-Targets/TSM/capex.md'));
  });
});
