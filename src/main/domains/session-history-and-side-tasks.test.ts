import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run, type Runs } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  BOT_COLLAB_TOOL_NAMES,
  BOT_COLLAB_TOOL_SPECS,
  createBotTasksDomain,
  executeBotCollabTool,
  MESSAGE_SIDE_TASK_SPEC,
  START_SIDE_TASK_SPEC,
  type AsyncBotTaskRecord,
} from './bot-collab-tools';
import { createBots } from './bots';
import type { Message } from './bots/types';
import type { Flows } from './flows';
import { createDomains } from './index';
import { createCalls } from './object-calls';
import { TOOL_CALL_NAME } from './tool-registry';
import { SESSION_HISTORY_READ_SPEC, SESSION_HISTORY_SEARCH_SPEC } from './tools/memory-tools';

function makeFakeExecution(
  run: Run,
  prepared: Awaited<ReturnType<ReturnType<typeof createDomains>['prepare']>>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => `att-${run.id}`,
    phase: () => {},
    delta: () => {},
    callTool: () => Promise.resolve(undefined),
    ask: async () => ({ decision: 'allow' }),
  };
}

test('session_history_search with omitted/empty query lists recent accessible turns newest-first and enforces ACL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-history-recent-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'History Analyst',
      role: 'Reviews prior conversations.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    const member = aclStore.savePrincipal({
      displayName: 'Isolated Member',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });

    const ownerSessA = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Owner Private A',
      visibility: 'private',
    }) as Item & { id: string };
    const sharedSessB = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Owner Shared B',
      visibility: 'shared',
    }) as Item & { id: string };
    const memberSessC = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Member Isolated C',
      visibility: 'private',
      origin: { kind: 'remote', principalId: member.id },
    }) as Item & { id: string };

    const baseTime = Date.now() - 60_000;
    const seedMessage = (msg: Message) => store.put(STORE_TABLES.messages, msg);

    seedMessage({
      id: 'msg-a-1',
      botId: bot.id,
      sessionId: ownerSessA.id,
      seq: 1,
      role: 'user',
      text: 'Oldest owner note with token Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secret123',
      createdAt: baseTime + 1_000,
    });
    seedMessage({
      id: 'msg-b-1',
      botId: bot.id,
      sessionId: sharedSessB.id,
      seq: 1,
      role: 'assistant',
      text: 'Middle shared summary',
      createdAt: baseTime + 2_000,
    });
    seedMessage({
      id: 'msg-b-compact',
      botId: bot.id,
      sessionId: sharedSessB.id,
      seq: 2,
      role: 'system',
      kind: 'compaction',
      text: 'Compaction marker that must be excluded',
      createdAt: baseTime + 2_500,
    });
    seedMessage({
      id: 'msg-a-2',
      botId: bot.id,
      sessionId: ownerSessA.id,
      seq: 2,
      role: 'assistant',
      text: 'Newest owner reply in session A',
      createdAt: baseTime + 3_000,
    });
    seedMessage({
      id: 'msg-c-1',
      botId: bot.id,
      sessionId: memberSessC.id,
      seq: 1,
      role: 'user',
      text: 'Member isolated turn in session C',
      createdAt: baseTime + 4_000,
    });

    const ownerRun = runtime.runs.start({
      requestId: 'req-hist-owner',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: ownerSessA.id },
      input: { text: 'List recent turns' },
    });
    const ownerExec = makeFakeExecution(ownerRun, await domains.prepare(ownerRun));

    // Omitted query lists recent accessible turns newest-first, redacting tokens and skipping compaction/system rows.
    const ownerOmitted = (await domains.callTool(ownerExec, 'att-1', 'tc-1', SESSION_HISTORY_SEARCH_SPEC.name, {
      limit: 10,
    })) as { matches: Array<{ messageId: string; sessionId: string; excerpt: string }>; hasMore: boolean };

    assert.equal(ownerOmitted.hasMore, false);
    assert.deepEqual(
      ownerOmitted.matches.map((m) => m.messageId),
      ['msg-c-1', 'msg-a-2', 'msg-b-1', 'msg-a-1'],
    );
    const oldestMatch = ownerOmitted.matches.find((m) => m.messageId === 'msg-a-1');
    assert.ok(oldestMatch);
    assert.equal(oldestMatch.excerpt.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_secret123'), false);
    assert.equal(oldestMatch.excerpt.includes('[REDACTED]'), true);

    // Empty query + excludeCurrentSession excludes ownerSessA and respects limit/hasMore.
    const ownerEmptyExcluded = (await domains.callTool(ownerExec, 'att-1', 'tc-2', SESSION_HISTORY_SEARCH_SPEC.name, {
      query: '   ',
      excludeCurrentSession: true,
      limit: 1,
    })) as { matches: Array<{ messageId: string; sessionId: string }>; hasMore: boolean };

    assert.equal(ownerEmptyExcluded.hasMore, true);
    assert.equal(ownerEmptyExcluded.matches.length, 1);
    assert.equal(ownerEmptyExcluded.matches[0]!.messageId, 'msg-c-1');
    assert.equal(
      ownerEmptyExcluded.matches.some((m) => m.sessionId === ownerSessA.id),
      false,
    );

    // Non-owner isolated principal MUST only see their own session C and NEVER owner private session A.
    const memberRun = runtime.runs.start({
      requestId: 'req-hist-member',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: memberSessC.id },
      input: { text: 'Show all recent turns' },
      origin: { kind: 'remote', principalId: member.id },
    });
    const memberExec = makeFakeExecution(memberRun, await domains.prepare(memberRun));
    const memberRecent = (await domains.callTool(
      memberExec,
      'att-2',
      'tc-3',
      SESSION_HISTORY_SEARCH_SPEC.name,
      {},
    )) as {
      matches: Array<{ messageId: string; sessionId: string; excerpt: string }>;
    };

    assert.deepEqual(
      memberRecent.matches.map((m) => m.messageId),
      ['msg-c-1'],
    );
    assert.equal(
      memberRecent.matches.some((m) => m.sessionId === ownerSessA.id),
      false,
    );
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session_history_read projects redacted workSteps when includeWorkSteps=true, omits by default, and enforces 16 KB cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-history-steps-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Step Historian',
      role: 'Recalls work steps.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const sess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Audit Session',
      visibility: 'private',
    }) as Item & { id: string };

    const pastRunId = 'run-past-audit-1';
    const pastRun: Run = {
      id: pastRunId,
      status: 'succeeded',
      lastSeq: 2,
      request: {
        requestId: 'req-past-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: sess.id },
        input: { text: 'Check deployment' },
      },
      createdAt: Date.now() - 10_000,
      startedAt: Date.now() - 9_500,
      endedAt: Date.now() - 8_000,
      text: 'Deployment checked.',
      steps: [
        {
          id: 'step-1',
          kind: 'tool',
          name: 'http_request',
          label: 'Fetch API using Bearer tok_live_1234567890abcdef123456',
          status: 'confirmed',
          startedAt: Date.now() - 9_400,
          endedAt: Date.now() - 9_000,
          summary: 'GET https://api.example.com header Bearer tok_live_1234567890abcdef123456 succeeded',
        },
        {
          id: 'step-2',
          kind: 'tool',
          name: 'run_shell',
          label: 'Verify key',
          status: 'failed',
          startedAt: Date.now() - 8_900,
          endedAt: Date.now() - 8_500,
          error: 'Auth rejected for sk-live-secretkey1234567890abcdef',
        },
      ],
    };
    store.put(STORE_TABLES.runs, pastRun);

    const now = Date.now() - 8_000;
    store.put(STORE_TABLES.messages, {
      id: 'm-user-1',
      botId: bot.id,
      sessionId: sess.id,
      seq: 1,
      role: 'user',
      text: 'Check deployment',
      createdAt: now - 1_000,
    } satisfies Message);
    store.put(STORE_TABLES.messages, {
      id: 'm-asst-1',
      botId: bot.id,
      sessionId: sess.id,
      seq: 2,
      role: 'assistant',
      text: 'Deployment checked.',
      runId: pastRunId,
      createdAt: now,
    } satisfies Message);

    const readerRun = runtime.runs.start({
      requestId: 'req-reader-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sess.id },
      input: { text: 'Inspect earlier steps' },
    });
    const readerExec = makeFakeExecution(readerRun, await domains.prepare(readerRun));

    // Default (includeWorkSteps omitted / false) omits workSteps completely.
    const defaultRead = (await domains.callTool(readerExec, 'att-r1', 'tc-r1', TOOL_CALL_NAME, {
      name: SESSION_HISTORY_READ_SPEC.name,
      arguments: { sessionId: sess.id },
    })) as { messages: Array<{ id: string; workSteps?: unknown }> };
    assert.equal(defaultRead.messages.length, 2);
    assert.equal(defaultRead.messages[0]!.workSteps, undefined);
    assert.equal(defaultRead.messages[1]!.workSteps, undefined);

    // includeWorkSteps: true projects redacted compact steps and never leaks Bearer or sk- tokens.
    const withSteps = (await domains.callTool(readerExec, 'att-r1', 'tc-r2', TOOL_CALL_NAME, {
      name: SESSION_HISTORY_READ_SPEC.name,
      arguments: { sessionId: sess.id, includeWorkSteps: true },
    })) as {
      messages: Array<{
        id: string;
        workSteps?: Array<{ name: string; label: string; status: string; summary?: string }>;
      }>;
    };
    assert.equal(withSteps.messages[0]!.workSteps, undefined);
    const steps = withSteps.messages[1]!.workSteps;
    assert.ok(Array.isArray(steps) && steps.length === 2);
    assert.equal(steps[0]!.name, 'http_request');
    assert.equal(steps[0]!.status, 'confirmed');
    assert.equal(steps[1]!.name, 'run_shell');
    assert.equal(steps[1]!.status, 'failed');

    const serialized = JSON.stringify(withSteps);
    assert.equal(serialized.includes('tok_live_1234567890abcdef123456'), false);
    assert.equal(serialized.includes('sk-live-secretkey1234567890abcdef'), false);
    assert.equal(serialized.includes('[REDACTED]'), true);

    // 16 KB response cap is strictly enforced even with many large assistant messages + 20 workSteps each.
    const bigSess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Large Step Session',
      visibility: 'private',
    }) as Item & { id: string };
    for (let i = 0; i < 12; i += 1) {
      const runId = `run-big-${i}`;
      const denseSteps = Array.from({ length: 20 }, (_, idx) => ({
        id: `s-${i}-${idx}`,
        kind: 'tool' as const,
        name: 'read_file',
        label: `Read chunk ${idx} of workspace file ${i}`,
        status: 'confirmed' as const,
        startedAt: now + i * 100 + idx,
        summary: `Summary payload ${i}-${idx}: ${'x'.repeat(180)}`,
      }));
      store.put(STORE_TABLES.runs, {
        id: runId,
        status: 'succeeded',
        lastSeq: 1,
        request: {
          requestId: `req-big-${i}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: bigSess.id },
          input: { text: `Prompt ${i}` },
        },
        createdAt: now + i * 100,
        text: `Reply ${i}: ${'y'.repeat(1_200)}`,
        steps: denseSteps,
      } satisfies Run);
      store.put(STORE_TABLES.messages, {
        id: `big-msg-${i}`,
        botId: bot.id,
        sessionId: bigSess.id,
        seq: i + 1,
        role: 'assistant',
        text: `Reply ${i}: ${'y'.repeat(1_200)}`,
        runId,
        createdAt: now + i * 100,
      } satisfies Message);
    }

    const cappedRead = (await domains.callTool(readerExec, 'att-r1', 'tc-r3', TOOL_CALL_NAME, {
      name: SESSION_HISTORY_READ_SPEC.name,
      arguments: { sessionId: bigSess.id, offset: 0, limit: 30, includeWorkSteps: true },
    })) as { hasMore: boolean; messages: Array<{ workSteps?: unknown[] }> };

    const byteSize = Buffer.byteLength(JSON.stringify(cappedRead), 'utf8');
    assert.ok(byteSize <= 16_384, `Expected response <= 16384 bytes, got ${byteSize}`);
    assert.equal(cappedRead.hasMore, true);
    assert.ok(cappedRead.messages.length >= 1);
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start_side_task(readOnly, maxOutputChars) persists metadata, sets origin.readOnlyOnly, and caps wakeup summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-side-readonly-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Research Bot',
      role: 'Researches topics in side threads.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const parentSess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Main Chat',
      visibility: 'private',
    }) as Item & { id: string };

    const parentRun = runtime.runs.start({
      requestId: 'req-parent-ro-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: parentSess.id },
      input: { text: 'Spawn read-only side task' },
    });
    const parentExec = makeFakeExecution(parentRun, await domains.prepare(parentRun));

    const started = (await domains.callTool(parentExec, 'att-p1', 'tc-ro-1', TOOL_CALL_NAME, {
      name: START_SIDE_TASK_SPEC.name,
      arguments: {
        request: 'Inspect architecture docs and summarize findings.',
        title: 'Arch Research',
        readOnly: true,
        maxOutputChars: 600,
      },
    })) as {
      started: boolean;
      taskId: string;
      childRunId: string;
      sessionId: string;
      readOnly?: boolean;
      maxOutputChars?: number;
    };

    assert.equal(started.started, true);
    assert.equal(started.readOnly, true);
    assert.equal(started.maxOutputChars, 600);

    const taskRecord = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId);
    assert.ok(taskRecord);
    assert.equal(taskRecord.childSessionId, started.sessionId);
    assert.equal(taskRecord.readOnly, true);
    assert.equal(taskRecord.maxOutputChars, 600);

    const childRun = runtime.runs.get(started.childRunId)!;
    assert.equal(childRun.request.origin?.readOnlyOnly, true);
    assert.equal(childRun.request.origin?.sideThread, true);
    assert.equal(childRun.request.target.sessionId, started.sessionId);
    const childText = String(childRun.request.input?.text ?? '');
    assert.ok(
      childText.startsWith(
        'Respond within 600 characters; read-only research mode — do not attempt edits or shell mutations.',
      ),
    );

    // Settle child run with oversized 2000-char output and verify parent wakeup summary is capped to 600 chars.
    const childPrepared = await domains.prepare(childRun);
    const longOutput = `${'A'.repeat(600)}${'B'.repeat(1_400)}`;
    const settledChild: Run = { ...childRun, status: 'succeeded', text: longOutput, endedAt: Date.now() };
    store.put(STORE_TABLES.runs, settledChild);
    domains.settle(settledChild, childPrepared);

    const updatedRecord = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId)!;
    assert.ok(updatedRecord.wakeupRunId, 'Expected parent wakeup run to be created on settlement');
    const wakeupRun = runtime.runs.get(updatedRecord.wakeupRunId)!;
    const wakeupInstruction = String(wakeupRun.request.input?.instruction ?? '');
    assert.ok(wakeupInstruction.includes('A'.repeat(600)));
    assert.equal(wakeupInstruction.includes('BBBB'), false, 'Wakeup summary must cap child output to 600 chars');
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('message_side_task supports active steer, settled resume on same childSessionId, readOnlyOnly preservation, and ACL rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-side-msg-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);

  try {
    // Verify spec exports.
    assert.ok(BOT_COLLAB_TOOL_SPECS.some((spec) => spec.name === MESSAGE_SIDE_TASK_SPEC.name));
    assert.equal(BOT_COLLAB_TOOL_NAMES.has(MESSAGE_SIDE_TASK_SPEC.name), true);

    const emptyMemory: Parameters<typeof createBots>[2] = () => ({ epoch: 0, items: [] });
    const bots = createBots(store, runtime.runs, emptyMemory, () => {});
    const calls = createCalls(store, runtime.runs, bots, {} as Flows);
    const botTasks = createBotTasksDomain(store, runtime.runs, bots);

    const botA = bots.handlers['bots.save']!({
      name: 'Main Bot',
      role: 'Coordinates side threads.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const botB = bots.handlers['bots.save']!({
      name: 'Other Bot',
      role: 'Cross-BOT delegation target.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    const sessMain = bots.handlers['conversations.create']!({
      botId: botA.id,
      title: 'Main Session',
      visibility: 'private',
    }) as Item & { id: string };
    const sessOther = bots.handlers['conversations.create']!({
      botId: botA.id,
      title: 'Other Session',
      visibility: 'private',
    }) as Item & { id: string };

    const parentRun = runtime.runs.start({
      requestId: 'req-msg-parent-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botA.id },
      target: { sessionId: sessMain.id },
      input: { text: 'Manage side task' },
    });
    const otherSessionRun = runtime.runs.start({
      requestId: 'req-msg-other-sess',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botA.id },
      target: { sessionId: sessOther.id },
      input: { text: 'Try cross-session hijack' },
    });

    const steeredCalls: Array<{ runId: string; text: string; requestId: string }> = [];
    let allowSteer = true;
    const steerableRuns: Runs & {
      steer: (runId: string, payload: { text: string; requestId: string }) => Promise<string>;
    } = {
      ...runtime.runs,
      steer: async (runId, payload) => {
        steeredCalls.push({ runId, text: payload.text, requestId: payload.requestId });
        return allowSteer ? 'steered' : 'unsupported';
      },
    };

    const makeExec = (run: Run): Execution => ({
      run,
      prepared: { sessionMode: 'new_owned', messages: [] },
      signal: new AbortController().signal,
      attempt: () => `att-${run.id}`,
      phase: () => {},
      delta: () => {},
      callTool: () => Promise.resolve(undefined),
      ask: async () => ({ decision: 'allow' }),
    });

    const callCollab = (run: Run, key: string, name: string, input: Data) =>
      executeBotCollabTool({
        store,
        runs: steerableRuns,
        calls,
        bots: () => bots,
        execution: makeExec(run),
        key,
        name,
        input,
        intent: () => {},
        nonOwnerRun: false,
        trustedAutoApprove: true,
        approve: async () => {},
      });

    // 1. Start a readOnly side task with maxOutputChars=650.
    const started = (await callCollab(parentRun, 'k-start-side', START_SIDE_TASK_SPEC.name, {
      request: 'Initial read-only scan',
      readOnly: true,
      maxOutputChars: 650,
    })) as { taskId: string; childRunId: string; sessionId: string };
    const originalSessionId = started.sessionId;
    const originalChildRunId = started.childRunId;

    // 2. While active, delivery='steer' invokes runs.steer and returns wakeKind='steered'.
    const steerResult = (await callCollab(parentRun, 'k-steer-1', MESSAGE_SIDE_TASK_SPEC.name, {
      taskId: started.taskId,
      message: 'Also check recent migrations.',
      delivery: 'steer',
    })) as { ok: boolean; taskId: string; wakeKind: string; childRunId: string; sessionId: string };

    assert.deepEqual(steerResult, {
      ok: true,
      taskId: started.taskId,
      wakeKind: 'steered',
      childRunId: originalChildRunId,
      sessionId: originalSessionId,
    });
    assert.equal(steeredCalls.length, 1);
    assert.equal(steeredCalls[0]!.runId, originalChildRunId);
    assert.equal(steeredCalls[0]!.text, 'Also check recent migrations.');

    // 3. Reject cross-session caller and non-side-task taskId.
    await assert.rejects(
      callCollab(otherSessionRun, 'k-cross-sess', MESSAGE_SIDE_TASK_SPEC.name, {
        taskId: started.taskId,
        message: 'Unauthorized follow-up',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'NOT_FOUND',
    );

    const regularTask = (await callCollab(parentRun, 'k-regular-bot-task', 'start_bot_task', {
      botId: botB.id,
      request: 'Regular cross-BOT task',
    })) as { taskId: string };
    await assert.rejects(
      callCollab(parentRun, 'k-non-side', MESSAGE_SIDE_TASK_SPEC.name, {
        taskId: regularTask.taskId,
        message: 'Cannot use message_side_task on non-side task',
      }),
      (err: unknown) => err instanceof HostError && err.code === 'NOT_FOUND',
    );

    // 4. Settle the initial child run (triggers wakeup #1), then resume via message_side_task on the SAME childSessionId.
    const firstChildRun = runtime.runs.get(originalChildRunId)!;
    const settledFirst: Run = {
      ...firstChildRun,
      status: 'succeeded',
      text: 'First pass complete.',
      endedAt: Date.now(),
    };
    store.put(STORE_TABLES.runs, settledFirst);
    botTasks.settleRun(settledFirst);
    const afterFirstSettle = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId)!;
    const firstWakeupRunId = afterFirstSettle.wakeupRunId;
    assert.ok(firstWakeupRunId);

    allowSteer = false;
    const resumed = (await callCollab(parentRun, 'k-resume-1', MESSAGE_SIDE_TASK_SPEC.name, {
      taskId: started.taskId,
      message: 'Dig deeper into findings from step 1.',
      delivery: 'queue',
    })) as { ok: boolean; taskId: string; wakeKind: string; childRunId: string; sessionId: string };

    assert.equal(resumed.ok, true);
    assert.equal(resumed.taskId, started.taskId);
    assert.equal(resumed.wakeKind, 'resumed');
    assert.equal(resumed.sessionId, originalSessionId, 'Resumed run must reuse the exact same childSessionId');
    assert.notEqual(resumed.childRunId, originalChildRunId);

    const resumedChildRun = runtime.runs.get(resumed.childRunId)!;
    assert.equal(resumedChildRun.request.trigger, 'object_call');
    assert.equal(resumedChildRun.request.target.sessionId, originalSessionId);
    assert.equal(resumedChildRun.request.detachFromParent, true);
    assert.equal(resumedChildRun.request.origin?.sideThread, true);
    assert.equal(resumedChildRun.request.origin?.readOnlyOnly, true, 'Follow-up run must preserve readOnlyOnly: true');
    assert.equal(resumedChildRun.request.origin?.parentSessionId, sessMain.id);
    assert.equal(resumedChildRun.request.input?.historyScope, 40);

    const runningRecord = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId)!;
    assert.equal(runningRecord.childRunId, resumed.childRunId);
    assert.equal(runningRecord.status, 'running');
    assert.equal(runningRecord.wakeupRunId, undefined);
    assert.equal(runningRecord.resultExcerpt, undefined);

    // 5. Settling the resumed child run triggers a fresh parent wakeup (#2) capped to maxOutputChars=650.
    const settledSecond: Run = {
      ...resumedChildRun,
      status: 'succeeded',
      text: `${'C'.repeat(650)}${'D'.repeat(500)}`,
      endedAt: Date.now(),
    };
    store.put(STORE_TABLES.runs, settledSecond);
    botTasks.settleRun(settledSecond);

    const afterSecondSettle = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId)!;
    assert.ok(afterSecondSettle.wakeupRunId);
    assert.notEqual(afterSecondSettle.wakeupRunId, firstWakeupRunId, 'Resumed child settlement must wake parent anew');
    const secondWakeup = runtime.runs.get(afterSecondSettle.wakeupRunId)!;
    const secondInstruction = String(secondWakeup.request.input?.instruction ?? '');
    assert.ok(secondInstruction.includes('C'.repeat(650)));
    assert.equal(secondInstruction.includes('DDDD'), false);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
