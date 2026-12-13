import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type Models,
  type PreparedRun,
  type Run,
  type Runs,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import type { createComputerUse } from '../integrations/computer-use';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  BOT_COLLAB_TOOL_NAMES,
  BOT_COLLAB_TOOL_SPECS,
  CANCEL_BOT_TASK_SPEC,
  createBotTasksDomain,
  executeBotCollabTool,
  MAX_ACTIVE_SIDE_THREADS,
  MESSAGE_SIDE_TASK_SPEC,
  START_SIDE_TASK_SPEC,
  type AsyncBotTaskRecord,
} from './bot-collab-tools';
import { UPDATE_BOT_SPEC } from './bot-lifecycle-tools';
import { createBots } from './bots';
import type { Message } from './bots/types';
import type { Flows } from './flows';
import { createDomains } from './index';
import { createMcp, type McpServerRecord } from './mcp';
import { createReviews } from './memory-reviews';
import { createCalls } from './object-calls';
import { DOCS_RENDER_PDF_SPEC } from './office-docs-tools';
import { TERMINAL_TOOL_NAMES } from './terminal-tools';
import { TOOL_CALL_NAME, TOOL_DESCRIBE_NAME } from './tool-registry';
import { createTools } from './tools';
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

test('3A-P0-2 & 3A-P1-6: docs_render_pdf registers on writable runs and readOnlyOnly strips write/shell/collab/CUA/write-MCP tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-readonly-reg-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);

  try {
    const emptyMemory: Parameters<typeof createBots>[2] = () => ({ epoch: 0, items: [] });
    const bots = createBots(store, runtime.runs, emptyMemory, () => {}, undefined, { dataRoot: dir });
    const calls = createCalls(store, runtime.runs, bots, {} as Flows);
    const mcp = createMcp(store);
    const reviews = createReviews(store, runtime.runs, bots, {} as Parameters<typeof createReviews>[3]);

    const bot = bots.handlers['bots.save']!({
      name: 'Research Specialist',
      role: 'Performs analysis and document generation.',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };
    const sess = bots.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Workspace Session',
      visibility: 'private',
    }) as Item & { id: string };

    // Seed a ready MCP server with one read-only tool and one write/mutating tool.
    const srv: McpServerRecord = {
      id: 'srv-demo',
      version: 1,
      name: 'Demo MCP',
      transport: 'stdio',
      command: 'demo-mcp',
      commandFingerprint: 'fp-demo',
      args: [],
      cwd: dir,
      env: {},
      secretNames: [],
      enabled: true,
      status: 'ready',
      tools: [
        {
          name: 'list_items',
          qualifiedName: 'mcp_srv_demo_list_items',
          description: 'List items (read-only)',
          inputSchema: { type: 'object', properties: {} },
          schemaDigest: 'd1',
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        {
          name: 'delete_item',
          qualifiedName: 'mcp_srv_demo_delete_item',
          description: 'Delete an item (mutating)',
          inputSchema: { type: 'object', properties: {} },
          schemaDigest: 'd2',
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        },
      ],
      updatedAt: Date.now(),
      environmentIdentity: 'test-env',
    };
    store.put(STORE_TABLES.mcp_servers, srv);

    const mockComputer = {
      isEnabled: () => true,
      isReady: () => true,
      listToolDefinitions: () => [
        { name: 'computer_click', description: 'Click screen', inputSchema: { type: 'object', properties: {} } },
      ],
    } as unknown as ReturnType<typeof createComputerUse>;

    const tools = createTools(store, runtime.runs, mcp, calls, reviews, undefined, mockComputer, {
      bots: () => bots,
      dataRoot: dir,
    });

    const collectAllToolNames = (prepared: PreparedRun): Set<string> => {
      const eager = (prepared.tools ?? []).map((t) => t.name);
      const deferred = Array.isArray(prepared.metadata?.deferredToolNames)
        ? (prepared.metadata.deferredToolNames as string[])
        : [];
      return new Set([...eager, ...deferred]);
    };

    // 1. Writable interactive run registers docs_render_pdf, write tools, shell/terminal, CUA, and both MCP tools.
    const writableRun = runtime.runs.start({
      requestId: 'req-writable-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sess.id },
      input: { text: 'Render PDF and inspect tools' },
    });
    const writablePrepared: PreparedRun = { sessionMode: 'new_owned', messages: [] };
    tools.decorate(writableRun, writablePrepared);
    const writableDeferred = (writablePrepared.metadata?.deferredToolNames ?? []) as string[];
    const writableAll = collectAllToolNames(writablePrepared);
    assert.equal(
      writableDeferred.includes(DOCS_RENDER_PDF_SPEC.name),
      true,
      'Writable run must register docs_render_pdf',
    );
    assert.equal(writableAll.has('write_file'), true);
    assert.equal(writableAll.has('run_shell'), true);
    assert.equal(writableAll.has('terminal_start'), true);
    assert.equal(writableAll.has('computer_click'), true);
    assert.equal(writableAll.has('mcp_srv_demo_list_items'), true);
    assert.equal(writableAll.has('mcp_srv_demo_delete_item'), true);

    // End-to-end tool_describe confirms docs_render_pdf is discoverable via the real tool registry.
    const writableExec = makeFakeExecution(writableRun, writablePrepared);
    const described = (await tools.callTool(writableExec, 'att-desc', 'tc-desc', TOOL_DESCRIBE_NAME, {
      names: [DOCS_RENDER_PDF_SPEC.name],
    })) as { tools: Array<{ name: string }> };
    assert.equal(
      described.tools.some((t) => t.name === DOCS_RENDER_PDF_SPEC.name),
      true,
    );

    // 2. Read-only side-task run strips all write, docs-write, shell/terminal, collab, CUA, and non-read-only MCP tools.
    const readOnlyRun = runtime.runs.start({
      requestId: 'req-ro-side-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sess.id },
      input: { text: 'Read-only research' },
      origin: { sideThread: true, readOnlyOnly: true },
    });
    const capSnap = evaluateRunCapabilities({
      store,
      run: readOnlyRun,
      probes: { computer: mockComputer, dataRoot: dir },
    });
    assert.equal(capSnap.byId.shell.ready, false);
    assert.equal(capSnap.byId.bot_collab.ready, false);
    assert.equal(capSnap.byId.computer_use.ready, false);

    const readOnlyPrepared: PreparedRun = { sessionMode: 'new_ephemeral', messages: [] };
    tools.decorate(readOnlyRun, readOnlyPrepared);
    const readOnlyAll = collectAllToolNames(readOnlyPrepared);

    for (const forbidden of [
      'write_file',
      'edit_file',
      'docs_make_docx',
      'docs_make_xlsx',
      'docs_make_pptx',
      'docs_render_pdf',
      'delegate_to_bot',
      'run_shell',
      'terminal_start',
      'terminal_read',
      'terminal_write',
      'terminal_stop',
      'computer_click',
      'http_request',
      'generate_image',
      'invoke_flow',
      'start_side_task',
      'message_side_task',
      'start_bot_task',
      'cancel_bot_task',
      'mcp_srv_demo_delete_item',
    ]) {
      assert.equal(readOnlyAll.has(forbidden), false, `readOnlyOnly run must NOT register ${forbidden}`);
    }

    for (const allowed of [
      'read_file',
      'search_files',
      'list_files',
      'docs_inspect_pdf',
      'get_bot',
      'mcp_srv_demo_list_items',
    ]) {
      assert.equal(readOnlyAll.has(allowed), true, `readOnlyOnly object_call run MUST register ${allowed}`);
    }
    assert.equal(readOnlyPrepared.metadata?.computerUseEnabled, false);

    // 3. Read-only owner bot_message run also retains session_history_* while stripping all write/shell/collab/CUA/write-MCP tools.
    const readOnlyChatRun = runtime.runs.start({
      requestId: 'req-ro-chat-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sess.id },
      input: { text: 'Read-only owner check' },
      origin: { readOnlyOnly: true },
    });
    const readOnlyChatPrepared: PreparedRun = { sessionMode: 'new_ephemeral', messages: [] };
    tools.decorate(readOnlyChatRun, readOnlyChatPrepared);
    const readOnlyChatAll = collectAllToolNames(readOnlyChatPrepared);
    for (const allowed of [
      'read_file',
      'search_files',
      'list_files',
      'session_history_search',
      'session_history_read',
      'mcp_srv_demo_list_items',
    ]) {
      assert.equal(readOnlyChatAll.has(allowed), true, `readOnlyOnly bot_message run MUST register ${allowed}`);
    }
    for (const forbidden of [
      'write_file',
      'docs_make_docx',
      'docs_render_pdf',
      'run_shell',
      'terminal_start',
      'delegate_to_bot',
      'computer_click',
      'mcp_srv_demo_delete_item',
    ]) {
      assert.equal(
        readOnlyChatAll.has(forbidden),
        false,
        `readOnlyOnly bot_message run must NOT register ${forbidden}`,
      );
    }
    tools.close();
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A-P2: disabling allowShell mid-run strips run_shell and terminal_* from metadata.deferredToolNames', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-shell-strip-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Shell Guard Bot',
      role: 'Tests mid-run shell stripping.',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };
    const sess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Shell Session',
      visibility: 'private',
    }) as Item & { id: string };

    const run = runtime.runs.start({
      requestId: 'req-shell-strip',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sess.id },
      input: { text: 'Turn off shell access' },
    });
    const prepared = await domains.prepare(run);
    const beforeDeferred = (prepared.metadata?.deferredToolNames ?? []) as string[];
    for (const tName of TERMINAL_TOOL_NAMES) {
      assert.equal(beforeDeferred.includes(tName), true, `Expected ${tName} in deferredToolNames before update`);
    }

    const exec = makeFakeExecution(run, prepared);
    await domains.callTool(exec, 'att-sh', 'tc-sh', TOOL_CALL_NAME, {
      name: UPDATE_BOT_SPEC.name,
      arguments: { allowShell: false },
    });

    const afterDeferred = (prepared.metadata?.deferredToolNames ?? []) as string[];
    assert.equal(afterDeferred.includes('run_shell'), false);
    for (const tName of TERMINAL_TOOL_NAMES) {
      assert.equal(afterDeferred.includes(tName), false, `Expected ${tName} stripped from deferredToolNames`);
    }
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A-P1-5: callTool forwards run-level execution.signal (not per-call signal) as runSignal to terminal_start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-term-signal-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Terminal Signal Bot',
      role: 'Verifies terminal runSignal binding.',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as Item & { id: string };
    const sess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Term Session',
      visibility: 'private',
    }) as Item & { id: string };

    const run = runtime.runs.start({
      requestId: 'req-term-sig',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: sess.id },
      input: { text: 'Start persistent process' },
    });
    const prepared = await domains.prepare(run);
    const runAc = new AbortController();
    const exec: Execution = { ...makeFakeExecution(run, prepared), signal: runAc.signal };
    const perCallAc = new AbortController();

    const started = (await domains.callTool(
      exec,
      'att-ts',
      'tc-ts-start',
      TOOL_CALL_NAME,
      { name: 'terminal_start', arguments: { command: 'sleep 20', waitMs: 50 } },
      { signal: perCallAc.signal },
    )) as { terminalId: string; running: boolean };
    assert.equal(started.running, true);

    // Aborting the per-call AbortController after start must NOT kill the session bound to runSignal.
    perCallAc.abort();
    await new Promise((r) => setTimeout(r, 80));
    const stillRunning = (await domains.callTool(exec, 'att-ts', 'tc-ts-read-1', TOOL_CALL_NAME, {
      name: 'terminal_read',
      arguments: { terminalId: started.terminalId, waitMs: 30 },
    })) as { running: boolean };
    assert.equal(stillRunning.running, true, 'Per-call signal abort must not terminate run-scoped terminal');

    // Aborting the run-level signal MUST terminate and dispose the terminal session.
    runAc.abort();
    // real-wait: allow spawned child process group kill to settle before re-listing
    await new Promise((r) => setTimeout(r, 150));
    const freshExec = makeFakeExecution(run, prepared);
    const listedAfterAbort = (await domains.callTool(freshExec, 'att-ts', 'tc-ts-read-2', TOOL_CALL_NAME, {
      name: 'terminal_read',
      arguments: {},
    })) as { terminals: Array<{ terminalId: string; running: boolean }> };
    const remainingRunning = listedAfterAbort.terminals.filter((t) => t.terminalId === started.terminalId && t.running);
    assert.equal(remainingRunning.length, 0, 'Run-level execution.signal abort must terminate terminal');
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A-P0-3 & 3A-P1-8: real createRuntime steer, non-destructive queue drain, history continuity, capacity limit, readOnlyOnly precedence, and follow-up card dedup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-side-runtime-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    assert.equal(typeof runtime.runs.steer, 'function', 'createRuntime().runs.steer must be a real function');

    const bot = domains.handlers['bots.save']!({
      name: 'Orchestrator Bot',
      role: 'Runs multi-turn side threads.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const parentSess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Parent Chat',
      visibility: 'private',
    }) as Item & { id: string };

    // Controlled mock Models adapter to test real live steer and turn-by-turn settlement on real createRuntime!
    const steerEvents: Array<{ runId: string; content: string }> = [];
    const executedPrompts: Array<{ runId: string; messages: Array<{ role: string; content: string }> }> = [];
    const turnGates = new Map<
      string,
      { resolve: (text: string) => void; started: Promise<void>; markStarted: () => void }
    >();
    const waitTurnStarted = (runId: string) => {
      let entry = turnGates.get(runId);
      if (!entry) {
        let markStarted = () => {};
        const started = new Promise<void>((r) => {
          markStarted = r;
        });
        entry = { resolve: () => {}, started, markStarted };
        turnGates.set(runId, entry);
      }
      return entry;
    };

    let steerEnabled = true;
    const mockModels: Models = {
      handlers: {},
      async execute(execution) {
        const rid = execution.run.id;
        executedPrompts.push({
          runId: rid,
          messages: execution.prepared.messages.map((m) => ({ role: m.role, content: m.content })),
        });
        const att = execution.attempt({ harness: 'mock', modelId: 'mock-1' });
        execution.phase(att, 'send_intent');
        execution.phase(att, 'accepted');
        if (execution.run.request.origin?.delegationWakeup === true) {
          execution.phase(att, 'terminal');
          return { text: 'Parent synthesized.' };
        }
        const gate = waitTurnStarted(rid);
        gate.markStarted();
        const text = await new Promise<string>((resolve) => {
          gate.resolve = resolve;
          execution.signal.addEventListener('abort', () => resolve(''), { once: true });
        });
        if (execution.signal.aborted) {
          execution.phase(att, 'terminal', { cancelled: true });
          throw new HostError('EXECUTION_CANCELLED');
        }
        execution.phase(att, 'terminal');
        return { text };
      },
      async steer(runId, message) {
        if (!steerEnabled) return 'unsupported';
        steerEvents.push({ runId, content: message.content });
        return 'steered';
      },
    };
    runtime.configure(domains, mockModels);
    runtime.resume();

    // Parent run intentionally carries `origin.readOnlyOnly: false` to verify readOnly: true cannot be clobbered!
    const parentRun = runtime.runs.start({
      requestId: 'req-parent-real-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: parentSess.id },
      input: { text: 'Run side thread lifecycle test' },
      origin: { readOnlyOnly: false },
    });
    const parentExec = makeFakeExecution(parentRun, await domains.prepare(parentRun));

    // 1. start_side_task persists initial user message in childSessionId and preserves readOnlyOnly: true over parentOrigin.readOnlyOnly: false.
    const started = (await domains.callTool(parentExec, 'att-1', 'tc-start', TOOL_CALL_NAME, {
      name: START_SIDE_TASK_SPEC.name,
      arguments: { request: 'Initial deep dive on auth module', readOnly: true, notifyOnComplete: true },
    })) as { taskId: string; childRunId: string; sessionId: string };

    const turn1RunId = started.childRunId;
    const turn1Run = runtime.runs.get(turn1RunId)!;
    assert.equal(
      turn1Run.request.origin?.readOnlyOnly,
      true,
      'parentOrigin.readOnlyOnly: false must not clobber readOnly: true',
    );
    assert.ok(typeof turn1Run.request.input?.messageId === 'string' && turn1Run.request.input.messageId.length > 0);
    const initialChildMsgs = store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.sessionId === started.sessionId && m.role === 'user');
    assert.equal(initialChildMsgs.length, 1);
    assert.equal(initialChildMsgs[0]!.text, 'Initial deep dive on auth module');

    // Wait for Turn 1 to enter running state on real runtime.
    await waitTurnStarted(turn1RunId).started;

    // 2. Real live steer via message_side_task({ delivery: 'steer' }) invokes runtime.runs.steer -> mockModels.steer.
    const steered = (await domains.callTool(parentExec, 'att-1', 'tc-steer', TOOL_CALL_NAME, {
      name: MESSAGE_SIDE_TASK_SPEC.name,
      arguments: { taskId: started.taskId, message: 'Also check OAuth refresh flow', delivery: 'steer' },
    })) as { ok: boolean; wakeKind: string; childRunId: string };
    assert.equal(steered.ok, true);
    assert.equal(steered.wakeKind, 'steered');
    assert.equal(steered.childRunId, turn1RunId);
    assert.equal(steerEvents.length, 1);
    assert.equal(steerEvents[0]!.runId, turn1RunId);
    assert.equal(steerEvents[0]!.content, 'Also check OAuth refresh flow');

    // 3. Non-destructive queueing: message_side_task({ delivery: 'queue' }) while active MUST NOT overwrite childRunId.
    steerEnabled = false;
    const queued = (await domains.callTool(parentExec, 'att-1', 'tc-queue', TOOL_CALL_NAME, {
      name: MESSAGE_SIDE_TASK_SPEC.name,
      arguments: { taskId: started.taskId, message: 'Now compare findings with session storage', delivery: 'queue' },
    })) as { ok: boolean; wakeKind: string; childRunId: string; queuedCount: number };
    assert.equal(queued.ok, true);
    assert.equal(queued.wakeKind, 'queued');
    assert.equal(
      queued.childRunId,
      turn1RunId,
      'Active childRunId must NOT be overwritten while turn 1 is still running',
    );
    assert.equal(queued.queuedCount, 1);

    const recordWhileQueued = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId)!;
    assert.equal(recordWhileQueued.childRunId, turn1RunId);
    assert.equal(recordWhileQueued.pendingFollowUps?.length, 1);

    // Finish Turn 1 -> Turn 1 persists assistant message, posts delegation card #1, and drains Turn 2 automatically!
    waitTurnStarted(turn1RunId).resolve('Turn 1 reply: Auth and OAuth refresh verified.');
    await runtime.runs.wait(turn1RunId);

    const recordAfterTurn1 = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, started.taskId)!;
    const turn2RunId = recordAfterTurn1.childRunId;
    assert.notEqual(turn2RunId, turn1RunId, 'Queued follow-up should launch as Turn 2 after Turn 1 settles');
    assert.equal(recordAfterTurn1.pendingFollowUps, undefined);

    // Wait for Turn 2 to start executing and verify Turn 2 sees Turn 1's user + steered + assistant messages!
    await waitTurnStarted(turn2RunId).started;
    const turn2Prompt = executedPrompts.find((p) => p.runId === turn2RunId);
    assert.ok(turn2Prompt, 'Turn 2 should have executed on real runtime');
    assert.ok(
      turn2Prompt.messages.some((m) => m.role === 'user' && m.content.includes('Initial deep dive on auth module')),
      'Turn 2 must see Turn 1 initial user message',
    );
    assert.ok(
      turn2Prompt.messages.some(
        (m) => m.role === 'assistant' && m.content.includes('Turn 1 reply: Auth and OAuth refresh verified.'),
      ),
      'Turn 2 must see Turn 1 assistant reply',
    );

    // Verify Turn 2 user message createdAt > Turn 1 assistant message createdAt.
    const childMsgs = store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.sessionId === started.sessionId)
      .sort((a, b) => a.seq - b.seq);
    const turn1Assistant = childMsgs.find((m) => m.role === 'assistant' && m.runId === turn1RunId)!;
    const turn2User = childMsgs.find((m) => m.role === 'user' && m.runId === turn2RunId)!;
    assert.ok(turn1Assistant && turn2User);
    assert.ok(
      turn2User.createdAt > turn1Assistant.createdAt,
      'Turn 2 user message timestamp must follow Turn 1 assistant reply',
    );
    assert.ok(turn2User.seq > turn1Assistant.seq);

    // Finish Turn 2 -> verify BOTH Turn 1 and Turn 2 delegation_result cards exist in parent session (not swallowed by taskId dedup)!
    waitTurnStarted(turn2RunId).resolve('Turn 2 reply: Session storage comparison complete.');
    await runtime.runs.wait(turn2RunId);

    const parentCards = store
      .list<Message>(STORE_TABLES.messages)
      .filter(
        (m) =>
          m.sessionId === parentSess.id && m.kind === 'delegation_result' && m.delegation?.taskId === started.taskId,
      );
    assert.equal(parentCards.length, 2, 'Follow-up turn completion card must NOT be swallowed by taskId-only dedup');
    assert.deepEqual(parentCards.map((c) => c.delegation?.childRunId).sort(), [turn1RunId, turn2RunId].sort());

    // 4. Test cancel_bot_task cancels active run AND clears pendingFollowUps.
    const cancelTarget = (await domains.callTool(parentExec, 'att-1', 'tc-start-c', TOOL_CALL_NAME, {
      name: START_SIDE_TASK_SPEC.name,
      arguments: { request: 'Task to cancel', notifyOnComplete: false },
    })) as { taskId: string; childRunId: string };
    await waitTurnStarted(cancelTarget.childRunId).started;
    await domains.callTool(parentExec, 'att-1', 'tc-queue-c', TOOL_CALL_NAME, {
      name: MESSAGE_SIDE_TASK_SPEC.name,
      arguments: { taskId: cancelTarget.taskId, message: 'Pending follow-up to drop', delivery: 'queue' },
    });
    await domains.callTool(parentExec, 'att-1', 'tc-cancel-c', TOOL_CALL_NAME, {
      name: CANCEL_BOT_TASK_SPEC.name,
      arguments: { taskId: cancelTarget.taskId },
    });
    await runtime.runs.wait(cancelTarget.childRunId);
    const cancelledRec = store.get<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, cancelTarget.taskId)!;
    assert.equal(cancelledRec.status, 'cancelled');
    assert.equal(cancelledRec.pendingFollowUps, undefined, 'cancel_bot_task must clear pendingFollowUps');

    // 5. MAX_ACTIVE_SIDE_THREADS enforced when resuming a settled side task via message_side_task!
    const activeFillerRuns: string[] = [];
    for (let i = 0; i < MAX_ACTIVE_SIDE_THREADS; i += 1) {
      const r = (await domains.callTool(parentExec, 'att-1', `tc-fill-${i}`, TOOL_CALL_NAME, {
        name: START_SIDE_TASK_SPEC.name,
        arguments: { request: `Active side filler ${i}`, notifyOnComplete: false },
      })) as { childRunId: string };
      activeFillerRuns.push(r.childRunId);
    }
    await assert.rejects(
      domains.callTool(parentExec, 'att-1', 'tc-resume-over-cap', TOOL_CALL_NAME, {
        name: MESSAGE_SIDE_TASK_SPEC.name,
        arguments: { taskId: started.taskId, message: 'Try resuming over capacity', delivery: 'queue' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SIDE_THREAD_LIMIT_EXCEEDED',
    );
    for (const rid of activeFillerRuns) runtime.runs.cancel(rid);
    await Promise.allSettled(activeFillerRuns.map((rid) => runtime.runs.wait(rid)));
    runtime.runs.cancel(parentRun.id);
  } finally {
    await domains.close();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3A-P2: bots.readSessionHistory accepts includeWorkSteps cleanly and ignores runs belonging to another BOT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-history-crossbot-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);

  try {
    const emptyMemory: Parameters<typeof createBots>[2] = () => ({ epoch: 0, items: [] });
    const bots = createBots(store, runtime.runs, emptyMemory, () => {});
    const botA = bots.handlers['bots.save']!({ name: 'Bot A', role: 'A' }) as Item & { id: string };
    const botB = bots.handlers['bots.save']!({ name: 'Bot B', role: 'B' }) as Item & { id: string };
    const sessA = bots.handlers['conversations.create']!({ botId: botA.id, title: 'Sess A' }) as Item & { id: string };

    // Seed a run owned by Bot B, referenced from a message row in Bot A's session (defense-in-depth scenario).
    const foreignRun: Run = {
      id: 'run-foreign-bot-b',
      status: 'succeeded',
      lastSeq: 1,
      request: {
        requestId: 'req-foreign-b',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botB.id },
        target: { sessionId: sessA.id },
        input: { text: 'Foreign run' },
      },
      createdAt: Date.now() - 2_000,
      text: 'Foreign output',
      steps: [
        {
          id: 'step-foreign-1',
          kind: 'tool',
          name: 'read_file',
          label: 'Sensitive step from Bot B',
          status: 'confirmed',
          startedAt: Date.now() - 1_500,
        },
      ],
    };
    store.put(STORE_TABLES.runs, foreignRun);
    store.put(STORE_TABLES.messages, {
      id: 'msg-cross-ref',
      botId: botA.id,
      sessionId: sessA.id,
      seq: 1,
      role: 'assistant',
      text: 'Assistant message with foreign runId',
      runId: foreignRun.id,
      createdAt: Date.now() - 1_000,
    } satisfies Message);

    const res = bots.readSessionHistory(botA.id, sessA.id, { includeWorkSteps: true });
    assert.equal(res.messages.length, 1);
    assert.equal(
      res.messages[0]!.workSteps,
      undefined,
      'Must not project workSteps from a run owned by a different BOT',
    );
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
