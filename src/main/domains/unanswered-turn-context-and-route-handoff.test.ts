import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Item, type Models, type PromptMessage, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { computeHarnessSessionKey } from '../context/session-keys';
import { buildHistorySince, peekNextRouteCandidatePolicy } from '../models/dispatch-handoff';
import { createModels } from '../models/index';
import { resolve, TABLE } from '../models/routes';
import type { Connection, OwnedSession } from '../models/types';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import type { Message, Session } from './bots/types';
import { MAX_RETAINED_UNANSWERED_RUNS } from './bots/unanswered-history';
import { createDomains } from './index';

function makeDomainHarness(dir: string, execute: Models['execute']) {
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
  const models: Models = { handlers: {}, execute };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    store,
    aclStore,
    runtime,
    domains,
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

function assertStrictAlternation(messages: readonly PromptMessage[]) {
  const nonSystem = messages.filter((m) => m.role !== 'system');
  assert.ok(nonSystem.length >= 1, 'must contain at least the current user message');
  assert.equal(nonSystem[0]!.role, 'user', 'first non-system message must be user');
  assert.equal(nonSystem[nonSystem.length - 1]!.role, 'user', 'last message must be current user');
  for (let i = 1; i < nonSystem.length; i += 1) {
    assert.notEqual(
      nonSystem[i]!.role,
      nonSystem[i - 1]!.role,
      `adjacent messages at ${i - 1} and ${i} must alternate roles`,
    );
  }
}

test('AC-1 & AC-2: failed user turns (including steered companion) are retained chronologically with status bridges and 1:1 historyIdGroups alignment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-unanswered-ac1-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const capturedPrepared: Array<{
    messages: PromptMessage[];
    metadata: Data | undefined;
  }> = [];
  let mode: 'fail_denied' | 'succeed' = 'fail_denied';

  const h = makeDomainHarness(dataDir, async (execution) => {
    capturedPrepared.push({
      messages: structuredClone(execution.prepared.messages),
      metadata: structuredClone(execution.prepared.metadata),
    });
    const att = execution.attempt({ modelId: 'fake' });
    execution.phase(att, 'send_intent');
    execution.phase(att, 'accepted');
    if (mode === 'fail_denied') {
      execution.phase(att, 'terminal', { code: 'MODEL_TOOL_DENIED', output: false });
      throw new HostError('MODEL_TOOL_DENIED');
    }
    execution.phase(att, 'terminal', { output: true });
    return { text: 'Evaluated TargetCo cleanly.' };
  });

  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Analyst Bot',
      role: 'Investment analyst.',
      workspacePath: wsDir,
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Daily candidates',
    }) as { id: string };

    // Seed a scheduled assistant turn (no completedSeq, matching the 08:57 production incident).
    const sessRow = h.store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    h.store.put<Message>(STORE_TABLES.messages, {
      id: 'run:sched-1',
      runId: 'sched-1',
      botId: bot.id,
      sessionId: session.id,
      seq: 1,
      role: 'assistant',
      text: 'Three pending decisions: TickerA, TickerB, and backlog gaps.',
      createdAt: Date.now() - 60_000,
    });
    h.store.put<Session>(STORE_TABLES.bot_sessions, { ...sessRow, nextSeq: 2 });

    // Failed turn 1 (A2UI card submit) -> MODEL_TOOL_DENIED.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-card-submit',
      text: '[A2UI Action] submit (track_a=open_check, track_b=keep)',
    }) as { runId: string; messageId: string };
    await h.runtime.runs.wait(t1.runId);

    // Failed turn 2 (stock question) -> MODEL_TOOL_DENIED, plus a steered companion on the same failed run.
    const t2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-target-co',
      text: 'Is TargetCo reasonably priced right now?',
    }) as { runId: string; messageId: string };
    await h.runtime.runs.wait(t2.runId);
    const afterT2Session = h.store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    h.store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-t2-steer',
      runId: t2.runId,
      botId: bot.id,
      sessionId: session.id,
      seq: afterT2Session.nextSeq,
      role: 'user',
      text: 'Also check lock-up selling pressure.',
      steered: true,
      createdAt: Date.now(),
    });
    h.store.put<Session>(STORE_TABLES.bot_sessions, { ...afterT2Session, nextSeq: afterT2Session.nextSeq + 1 });

    // Recovery turn ("Continue") succeeds.
    mode = 'succeed';
    const t3 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-continue',
      text: 'Continue',
    }) as { runId: string; messageId: string };
    await h.runtime.runs.wait(t3.runId);

    const recovery = capturedPrepared[capturedPrepared.length - 1]!;
    assertStrictAlternation(recovery.messages);

    const nonSystem = recovery.messages.filter((m) => m.role !== 'system');
    // Expected: [U(leading prior_assistant + card submit), A(failed bridge 1), U(TargetCo + steer), A(failed bridge 2), U(Continue)]
    assert.equal(nonSystem.length, 5);
    assert.match(nonSystem[0]!.content, /<prior_assistant_message>/);
    assert.match(nonSystem[0]!.content, /track_b=keep/);
    assert.equal(nonSystem[1]!.role, 'assistant');
    assert.match(nonSystem[1]!.content, /<tidehand_turn_status status="failed" code="MODEL_TOOL_DENIED">/);
    assert.equal(nonSystem[2]!.role, 'user');
    assert.match(nonSystem[2]!.content, /Is TargetCo reasonably priced right now\?/);
    assert.match(nonSystem[2]!.content, /Also check lock-up selling pressure\./);
    assert.equal(nonSystem[3]!.role, 'assistant');
    assert.match(nonSystem[3]!.content, /<tidehand_turn_status status="failed" code="MODEL_TOOL_DENIED">/);
    assert.equal(nonSystem[4]!.role, 'user');
    assert.match(nonSystem[4]!.content, /Continue/);

    // Verify 1:1 historyIdGroups & historyMaxSeqs alignment + hasTrailingUnansweredTurns flag.
    const groups = recovery.metadata?.historyIdGroups as string[][];
    const maxSeqs = recovery.metadata?.historyMaxSeqs as number[];
    assert.equal(groups.length, nonSystem.length - 1);
    assert.equal(maxSeqs.length, nonSystem.length - 1);
    assert.equal(recovery.metadata?.hasTrailingUnansweredTurns, true);

    // AC-5: Verify buildHistorySince retains failed pair intact at or above floor and drops it below floor.
    const runObj = h.store.get<Run>(STORE_TABLES.runs, t3.runId)!;
    const preparedStub = {
      messages: recovery.messages,
      sessionMode: 'resume_owned' as const,
      sessionRef: session.id,
      metadata: recovery.metadata,
    };
    const floorAtT2 = h.store.get<Message>(STORE_TABLES.messages, t2.messageId)!.seq;
    const sinceT2 = buildHistorySince({
      store: h.store,
      run: runObj,
      prepared: preparedStub,
      isOwned: true,
      floor: floorAtT2,
    });
    assertStrictAlternation(sinceT2);
    const sinceT2NonSys = sinceT2.filter((m) => m.role !== 'system');
    assert.equal(sinceT2NonSys.length, 3, 'should retain only T2 user + bridge + current Continue');
    assert.match(sinceT2NonSys[0]!.content, /TargetCo/);
    assert.match(sinceT2NonSys[1]!.content, /status="failed"/);
    assert.match(sinceT2NonSys[2]!.content, /Continue/);

    // Verify synthetic bridges were NOT persisted to SQLite messages.
    const persisted = h.store.list<Message>(STORE_TABLES.messages).filter((m) => m.sessionId === session.id);
    assert.ok(!persisted.some((m) => m.text.includes('<tidehand_turn_status')));
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-2b & AC-3: caps retained unanswered runs at MAX_RETAINED_UNANSWERED_RUNS (5) and annotates cancelled turns strictly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-unanswered-cap-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const captured: PromptMessage[][] = [];
  let outcome: 'fail' | 'cancel' | 'succeed' = 'fail';
  let onCancelRunStarted: (() => void) | undefined;

  const h = makeDomainHarness(dataDir, async (execution) => {
    captured.push(structuredClone(execution.prepared.messages));
    const att = execution.attempt({ modelId: 'fake' });
    execution.phase(att, 'send_intent');
    execution.phase(att, 'accepted');
    if (outcome === 'fail') {
      execution.phase(att, 'terminal', { code: 'MODEL_RATE_LIMITED', output: false });
      throw new HostError('MODEL_RATE_LIMITED');
    }
    if (outcome === 'cancel') {
      await new Promise<void>((resolve) => {
        onCancelRunStarted?.();
        execution.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      execution.phase(att, 'terminal', { cancelled: true, output: false });
      throw new HostError('EXECUTION_CANCELLED');
    }
    execution.phase(att, 'terminal', { output: true });
    return { text: 'OK' };
  });

  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Cap Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    // 6 consecutive failed runs + 1 cancelled run = 7 unanswered runs total.
    for (let i = 1; i <= 6; i += 1) {
      const r = h.domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: `req-fail-${i}`,
        text: `FAILED_TURN_${i}`,
      }) as { runId: string };
      await h.runtime.runs.wait(r.runId);
    }

    outcome = 'cancel';
    const startedPromise = new Promise<void>((resolve) => {
      onCancelRunStarted = resolve;
    });
    const rc = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cancel-7',
      text: 'CANCELLED_TURN_7',
    }) as { runId: string };
    await startedPromise;
    h.runtime.runs.cancel(rc.runId);
    const rcSettled = await h.runtime.runs.wait(rc.runId);
    assert.equal(rcSettled.status, 'cancelled');

    outcome = 'succeed';
    const finalRun = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-final',
      text: 'FINAL_CONTINUE',
    }) as { runId: string };
    await h.runtime.runs.wait(finalRun.runId);

    const finalMsgs = captured[captured.length - 1]!;
    assertStrictAlternation(finalMsgs);
    const joined = finalMsgs.map((m) => m.content).join('\n');

    // Only the 5 most recent (FAILED_TURN_3..6 + CANCELLED_TURN_7) should be retained.
    assert.equal(MAX_RETAINED_UNANSWERED_RUNS, 5);
    assert.doesNotMatch(joined, /FAILED_TURN_1/);
    assert.doesNotMatch(joined, /FAILED_TURN_2/);
    for (const token of ['FAILED_TURN_3', 'FAILED_TURN_4', 'FAILED_TURN_5', 'FAILED_TURN_6', 'CANCELLED_TURN_7']) {
      assert.ok(joined.includes(token), `expected ${token} to be retained within cap`);
    }
    const cancelBridge = finalMsgs.find((m) => m.role === 'assistant' && m.content.includes('status="cancelled"'));
    assert.ok(cancelBridge, 'must include cancelled status bridge');
    assert.match(cancelBridge.content, /Only resume or act on this stopped request if the user explicitly asks/);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4: excludes non-terminal/orphaned user messages and never duplicates retried messages in prior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-unanswered-ac4-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const captured: PromptMessage[][] = [];
  let shouldFail = true;

  const h = makeDomainHarness(dataDir, async (execution) => {
    captured.push(structuredClone(execution.prepared.messages));
    const att = execution.attempt({ modelId: 'fake' });
    execution.phase(att, 'send_intent');
    execution.phase(att, 'accepted');
    if (shouldFail) {
      execution.phase(att, 'terminal', { code: 'MODEL_PROVIDER_FAILED', output: false });
      throw new HostError('MODEL_PROVIDER_FAILED');
    }
    execution.phase(att, 'terminal', { output: true });
    return { text: 'Recovered.' };
  });

  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Retry Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    // Seed an orphaned user message (no run record) and an in-flight running message before the failed turn.
    const sessRow = h.store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    h.store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-orphan',
      botId: bot.id,
      sessionId: session.id,
      seq: 1,
      role: 'user',
      text: 'ORPHANED_NO_RUN_MSG',
      createdAt: Date.now() - 20_000,
    });
    h.store.put<Run>(STORE_TABLES.runs, {
      id: 'run-still-running',
      version: 1,
      status: 'running',
      request: {
        requestId: 'req-running',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'INFLIGHT_RUNNING_MSG', messageId: 'msg-inflight' },
      },
      createdAt: Date.now() - 15_000,
      updatedAt: Date.now() - 15_000,
      lastSeq: 1,
      text: '',
    });
    h.store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-inflight',
      runId: 'run-still-running',
      botId: bot.id,
      sessionId: session.id,
      seq: 2,
      role: 'user',
      text: 'INFLIGHT_RUNNING_MSG',
      createdAt: Date.now() - 15_000,
    });
    h.store.put<Session>(STORE_TABLES.bot_sessions, { ...sessRow, nextSeq: 3 });

    const failed = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-to-retry',
      text: 'RETRY_TARGET_PROMPT',
    }) as { runId: string };
    await h.runtime.runs.wait(failed.runId);

    // Retry the failed run directly: RETRY_TARGET_PROMPT must appear ONLY once (as current, not in prior).
    shouldFail = false;
    const retried = h.domains.handlers['conversations.retry']({
      botId: bot.id,
      runId: failed.runId,
      requestId: 'req-retry-exec',
    }) as { runId: string };
    await h.runtime.runs.wait(retried.runId);

    const retryMsgs = captured[captured.length - 1]!;
    assertStrictAlternation(retryMsgs);
    const nonSys = retryMsgs.filter((m) => m.role !== 'system');
    assert.equal(
      nonSys.length,
      1,
      'retried message must not be duplicated into prior, and orphan/running must be excluded',
    );
    assert.equal(nonSys[0]!.content.includes('RETRY_TARGET_PROMPT'), true);
    assert.equal(nonSys[0]!.content.includes('ORPHANED_NO_RUN_MSG'), false);
    assert.equal(nonSys[0]!.content.includes('INFLIGHT_RUNNING_MSG'), false);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-6 & AC-7: trailing unanswered turn forces native-session rebuild and explicit direct->modelRoute switch preserves bounded history while respecting strict_always_ask and mid-route fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-route-rebuild-ac67-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const protectedValues = new Map<string, string>();
  const runtimeCalls: Array<{
    connectionId: string;
    handle: string | undefined;
    messages: PromptMessage[];
  }> = [];
  const seenApprovals: Data[] = [];
  let failNextOnConnId: string | undefined;
  let handleSeq = 0;
  let modelsRef: ReturnType<typeof createModels> | undefined;

  const h = makeDomainHarness(dataDir, async (execution) => {
    assert.ok(modelsRef);
    return await modelsRef.execute(execution);
  });

  modelsRef = createModels(
    h.store,
    {
      get: async (id) => protectedValues.get(id),
      set: async (id, value) => {
        protectedValues.set(id, value);
      },
      remove: async (id) => {
        protectedValues.delete(id);
      },
    },
    {
      runtimes: {
        pi: {
          tools: true,
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1' }],
          run: async (input) => {
            if (input.messages[0]?.content === 'Reply with OK.') {
              input.sent();
              input.accepted();
              return { text: 'OK' };
            }
            runtimeCalls.push({
              connectionId: input.connection.id,
              handle: input.handle,
              messages: structuredClone(input.messages),
            });
            input.sent();
            input.accepted();
            if (failNextOnConnId === input.connection.id) {
              failNextOnConnId = undefined;
              throw new HostError('MODEL_TOOL_DENIED');
            }
            handleSeq += 1;
            return {
              text: `reply-${handleSeq}-from-${input.connection.name}`,
              handle: input.handle ?? `native-handle-${handleSeq}`,
            };
          },
        },
      },
    },
  );

  h.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      seenApprovals.push(record.details as Data);
      queueMicrotask(() => {
        h.runtime.handlers['attention.respond']?.({
          requestId: `allow-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  const modelApi = async <T = Data>(command: string, input: Data = {}): Promise<T> =>
    (await modelsRef!.handlers[`models.${command}`](input)) as T;

  try {
    const connA = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderA',
      baseUrl: 'http://127.0.0.1:6301/v1',
      apiKey: 'k-a',
    });
    const connB = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderB',
      baseUrl: 'http://127.0.0.1:6302/v1',
      apiKey: 'k-b',
    });
    const connC = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderC',
      baseUrl: 'http://127.0.0.1:6303/v1',
      apiKey: 'k-c',
    });
    for (const c of [connA, connB, connC]) {
      await modelApi('saveManualModel', { connectionId: c.id, modelId: 'text-1', name: 'Text 1' });
      await modelApi('test', { connectionId: c.id, modelId: 'text-1' });
    }

    // Create a route [connB, connC] with autoFallback: false under ask_on_cross_provider.
    await modelApi('setHandoffPolicy', { policy: 'ask_on_cross_provider' });
    const routeBC = await modelApi<{ id: string }>('saveRoute', {
      name: 'RouteBC',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: false,
      enabled: true,
      candidates: [
        { connectionId: connB.id, modelId: 'text-1', enabled: true },
        { connectionId: connC.id, modelId: 'text-1', enabled: true },
      ],
    });

    let bot = h.domains.handlers['bots.save']({
      name: 'Switch Bot',
      role: 'SPECIAL_BOT_ROLE_INSTRUCTION',
      workspacePath: wsDir,
      selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' },
    }) as { id: string; version: number };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    // AC-6 Part 1: Turn 1 succeeds on connA -> establishes native-handle-1.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac6-1',
      text: 'SEED_HISTORY_FACT_ALPHA',
    }) as { runId: string };
    await h.runtime.runs.wait(t1.runId);
    const savedOwnedAfterT1 = h.store.get<Item & { handle?: string }>(
      TABLE.session,
      computeHarnessSessionKey(bot.id, session.id),
    );
    assert.equal(savedOwnedAfterT1?.handle, 'native-handle-1');

    // AC-6 Part 2: Turn 2 is interrupted mid-run on SAME connA (model did not switch, handle-1 is still persisted).
    failNextOnConnId = connA.id;
    const t2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac6-2',
      text: 'FAILED_QUESTION_BETA',
    }) as { runId: string };
    const t2Settled = await h.runtime.runs.wait(t2.runId);
    assert.equal(t2Settled.status, 'interrupted', 'turn 2 must settle as interrupted');

    // AC-6 Part 3: Turn 3 ("Continue") on SAME connA must force wantOwned=false (handle=undefined) and replay FAILED_QUESTION_BETA.
    runtimeCalls.length = 0;
    const t3 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac6-3',
      text: 'Continue',
    }) as { runId: string };
    await h.runtime.runs.wait(t3.runId);
    assert.equal(runtimeCalls.length, 1);
    assert.equal(
      runtimeCalls[0]!.handle,
      undefined,
      'trailing unanswered turn must force fresh native session rebuild',
    );
    assert.ok(
      runtimeCalls[0]!.messages.some((m) => m.content.includes('FAILED_QUESTION_BETA')),
      'rebuilt native session must receive the interrupted user turn',
    );
    assert.ok(
      runtimeCalls[0]!.messages.some((m) => m.content.includes('<tidehand_turn_status status="interrupted"')),
      'rebuilt native session must receive the factual interrupted status bridge',
    );

    // AC-6 Part 4: Turn 4 (next normal turn after recovery) resumes the newly persisted warm handle!
    const savedOwnedAfterT3 = h.store.get<Item & { handle?: string }>(
      TABLE.session,
      computeHarnessSessionKey(bot.id, session.id),
    );
    assert.ok(savedOwnedAfterT3?.handle && savedOwnedAfterT3.handle !== 'native-handle-1');
    runtimeCalls.length = 0;
    const t4 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac6-4',
      text: 'Normal follow-up',
    }) as { runId: string };
    await h.runtime.runs.wait(t4.runId);
    assert.equal(
      runtimeCalls[0]!.handle,
      savedOwnedAfterT3!.handle,
      'next normal turn after recovery must resume warm native session handle',
    );

    // AC-7 Part 1: Switch BOT from direct connA -> modelRoute RouteBC under ask_on_cross_provider (autoFallback: false).
    // Initial entry into connB must NOT prompt model_handoff and MUST preserve bounded history + full BOT role.
    bot = h.domains.handlers['bots.save']({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'Switch Bot',
      role: 'SPECIAL_BOT_ROLE_INSTRUCTION',
      workspacePath: wsDir,
      selection: { kind: 'modelRoute', routeId: routeBC.id },
    }) as { id: string; version: number };
    runtimeCalls.length = 0;
    seenApprovals.length = 0;
    const t5 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac7-1',
      text: 'After switching to RouteBC',
    }) as { runId: string };
    await h.runtime.runs.wait(t5.runId);
    assert.equal(
      seenApprovals.length,
      0,
      'explicit direct->modelRoute switch must not prompt under ask_on_cross_provider',
    );
    assert.equal(runtimeCalls[0]!.connectionId, connB.id);
    assert.ok(
      runtimeCalls[0]!.messages.some((m) => m.content.includes('SEED_HISTORY_FACT_ALPHA')),
      'explicit direct->modelRoute switch must preserve bounded history',
    );
    assert.ok(
      runtimeCalls[0]!.messages.some((m) => m.role === 'system' && m.content.includes('SPECIAL_BOT_ROLE_INSTRUCTION')),
      'explicit direct->modelRoute switch must preserve full BOT system segments',
    );

    // AC-7 Part 1b: Same-route cross-provider fallback on RouteBC (autoFallback: false) under ask_on_cross_provider
    // must still prompt model_handoff (explicitRouteEntrySwitch does NOT apply to same-route fallback).
    const routeBCToC = await modelApi<{ id: string }>('saveRoute', {
      id: routeBC.id,
      expectedVersion: 1,
      name: 'RouteBC',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: false,
      enabled: true,
      candidates: [
        { connectionId: connB.id, modelId: 'text-1', enabled: false },
        { connectionId: connC.id, modelId: 'text-1', enabled: true },
      ],
    });
    assert.equal(routeBCToC.id, routeBC.id);
    runtimeCalls.length = 0;
    seenApprovals.length = 0;
    const t5b = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac7-same-route-fallback',
      text: 'Same route fallback to connC',
    }) as { runId: string };
    await h.runtime.runs.wait(t5b.runId);
    assert.equal(
      seenApprovals.length,
      1,
      'same-route cross-provider fallback under ask_on_cross_provider (autoFallback: false) must still prompt model_handoff',
    );
    assert.equal(runtimeCalls[0]!.connectionId, connC.id);

    // AC-7 Part 2: Under strict_always_ask, switching from RouteBC -> RouteAOnly STILL prompts and strips history!
    await modelApi('setHandoffPolicy', { policy: 'strict_always_ask' });
    const routeAOnly = await modelApi<{ id: string }>('saveRoute', {
      name: 'RouteAOnly',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: false,
      enabled: true,
      candidates: [{ connectionId: connA.id, modelId: 'text-1', enabled: true }],
    });
    bot = h.domains.handlers['bots.save']({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'Switch Bot',
      role: 'SPECIAL_BOT_ROLE_INSTRUCTION',
      workspacePath: wsDir,
      selection: { kind: 'modelRoute', routeId: routeAOnly.id },
    }) as { id: string; version: number };
    runtimeCalls.length = 0;
    seenApprovals.length = 0;
    const t6 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-ac7-strict',
      text: 'Under strict policy',
    }) as { runId: string };
    await h.runtime.runs.wait(t6.runId);
    assert.equal(seenApprovals.length, 1, 'strict_always_ask must still prompt model_handoff on route switch');
    assert.equal(runtimeCalls[0]!.connectionId, connA.id);
    assert.ok(
      !runtimeCalls[0]!.messages.some((m) => m.content.includes('SEED_HISTORY_FACT_ALPHA')),
      'strict_always_ask must still strip prior history',
    );
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-8: failed turns from owner never leak into a non-owner guest run in a shared session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-unanswered-ac8-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const captured: PromptMessage[][] = [];
  let failTurn = true;

  const h = makeDomainHarness(dataDir, async (execution) => {
    captured.push(structuredClone(execution.prepared.messages));
    const att = execution.attempt({ modelId: 'fake' });
    execution.phase(att, 'send_intent');
    execution.phase(att, 'accepted');
    if (failTurn) {
      execution.phase(att, 'terminal', { code: 'MODEL_PROVIDER_FAILED', output: false });
      throw new HostError('MODEL_PROVIDER_FAILED');
    }
    execution.phase(att, 'terminal', { output: true });
    return { text: 'Guest reply.' };
  });

  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Shared Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
    }) as { id: string };
    const guest = h.aclStore.savePrincipal({
      displayName: 'Guest Alice',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: { memoryAccess: 'none', workspaceBrowseAndDiff: false, allowHostMcpAndCua: false },
    });
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'shared',
      visibility: 'shared',
    }) as { id: string };

    // Owner sends a sensitive prompt that fails.
    const ownerFailed = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-owner-fail',
      text: 'OWNER_PRIVATE_FAILED_SECRET_42',
    }) as { runId: string };
    await h.runtime.runs.wait(ownerFailed.runId);

    // Guest sends a follow-up in the shared session: must NOT see owner's failed turn.
    failTurn = false;
    const guestTurn = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-guest-1',
      text: 'Hello from guest',
      origin: { kind: 'remote_mobile', principalId: guest.id },
    }) as { runId: string };
    await h.runtime.runs.wait(guestTurn.runId);

    const guestMsgs = captured[captured.length - 1]!;
    const joined = guestMsgs.map((m) => m.content).join('\n');
    assert.ok(!joined.includes('OWNER_PRIVATE_FAILED_SECRET_42'), 'owner failed turn must never leak to guest');
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR-1: queued user turn failing after earlier turn settles forces native rebuild, keeps [U1, A1, U2, bridge, Continue] order, and never leaks U1 past buildHistorySince floor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr1-queued-fail-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const protectedValues = new Map<string, string>();
  const runtimeCalls: Array<{ handle: string | undefined; messages: PromptMessage[] }> = [];
  let releaseT1!: () => void;
  let t1Started!: () => void;
  const t1StartedPromise = new Promise<void>((resolvePromise) => {
    t1Started = resolvePromise;
  });
  const t1Gate = new Promise<void>((resolvePromise) => {
    releaseT1 = resolvePromise;
  });
  let handleSeq = 0;
  let modelsRef: ReturnType<typeof createModels> | undefined;

  const h = makeDomainHarness(dataDir, async (execution) => {
    assert.ok(modelsRef);
    return await modelsRef.execute(execution);
  });

  modelsRef = createModels(
    h.store,
    {
      get: async (id) => protectedValues.get(id),
      set: async (id, value) => {
        protectedValues.set(id, value);
      },
      remove: async (id) => {
        protectedValues.delete(id);
      },
    },
    {
      runtimes: {
        pi: {
          tools: true,
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1' }],
          run: async (input) => {
            if (input.messages[0]?.content === 'Reply with OK.') {
              input.sent();
              input.accepted();
              return { text: 'OK' };
            }
            runtimeCalls.push({
              handle: input.handle,
              messages: structuredClone(input.messages),
            });
            input.sent();
            input.accepted();
            const lastUser = [...input.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
            if (lastUser.includes('QUEUED_T1_USER')) {
              t1Started();
              await t1Gate;
              handleSeq += 1;
              return { text: 'T1_ANSWER_ALPHA', handle: `native-handle-${handleSeq}` };
            }
            if (lastUser.includes('QUEUED_T2_WILL_FAIL')) {
              throw new HostError('MODEL_TOOL_DENIED');
            }
            handleSeq += 1;
            return { text: 'T3_RECOVERED', handle: input.handle ?? `native-handle-${handleSeq}` };
          },
        },
      },
    },
  );

  const modelApi = async <T = Data>(command: string, input: Data = {}): Promise<T> =>
    (await modelsRef!.handlers[`models.${command}`](input)) as T;

  try {
    const connA = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderA',
      baseUrl: 'http://127.0.0.1:6311/v1',
      apiKey: 'k-a',
    });
    await modelApi('saveManualModel', { connectionId: connA.id, modelId: 'text-1', name: 'Text 1' });
    await modelApi('test', { connectionId: connA.id, modelId: 'text-1' });

    const bot = h.domains.handlers['bots.save']({
      name: 'Queue Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
      selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' },
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    // Start T1 (U1 seq=1) and queue T2 (U2 seq=2) while T1 is still running.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr1-t1',
      text: 'QUEUED_T1_USER',
    }) as { runId: string; messageId: string };
    await t1StartedPromise;

    const t2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr1-t2',
      text: 'QUEUED_T2_WILL_FAIL',
    }) as { runId: string; messageId: string };

    // Release T1 so A1 lands at seq=3 (> U2.seq=2) and persists native-handle-1; then T2 dequeues and fails.
    releaseT1();
    await h.runtime.runs.wait(t1.runId);
    const t2Settled = await h.runtime.runs.wait(t2.runId);
    assert.ok(t2Settled.status === 'failed' || t2Settled.status === 'interrupted');

    // Now send T3 ("Continue"): must rebuild native session (handle === undefined) and order [U1, A1, U2, bridge, Continue].
    runtimeCalls.length = 0;
    const t3 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr1-t3',
      text: 'Continue',
    }) as { runId: string; messageId: string };
    await h.runtime.runs.wait(t3.runId);

    assert.equal(runtimeCalls.length, 1);
    assert.equal(runtimeCalls[0]!.handle, undefined, 'queued failed turn U2 must force native-session rebuild');
    assertStrictAlternation(runtimeCalls[0]!.messages);
    const nonSys = runtimeCalls[0]!.messages.filter((m) => m.role !== 'system');
    assert.equal(nonSys.length, 5);
    assert.match(nonSys[0]!.content, /QUEUED_T1_USER/);
    assert.ok(!nonSys[0]!.content.includes('QUEUED_T2_WILL_FAIL'), 'U2 must never merge into answered U1');
    assert.match(nonSys[1]!.content, /T1_ANSWER_ALPHA/);
    assert.ok(!nonSys[1]!.content.includes('<tidehand_turn_status'), 'A1 must never be preceded by U2 failure bridge');
    assert.match(nonSys[2]!.content, /QUEUED_T2_WILL_FAIL/);
    assert.match(nonSys[3]!.content, /<tidehand_turn_status/);
    assert.match(nonSys[4]!.content, /Continue/);

    // Verify buildHistorySince(floor = U2.seq) does NOT leak U1 (seq=1 < U2.seq=2).
    const t3Run = h.store.get<Run>(STORE_TABLES.runs, t3.runId)!;
    const preparedT3 = await h.domains.prepare(t3Run);
    const u2Seq = h.store.get<Message>(STORE_TABLES.messages, t2.messageId)!.seq;
    const sinceU2 = buildHistorySince({
      store: h.store,
      run: t3Run,
      prepared: preparedT3,
      isOwned: true,
      floor: u2Seq,
    });
    const joinedSinceU2 = sinceU2.map((m) => m.content).join('\n');
    assert.ok(!joinedSinceU2.includes('QUEUED_T1_USER'), 'buildHistorySince must never leak pre-floor U1');
    assert.ok(joinedSinceU2.includes('QUEUED_T2_WILL_FAIL'), 'buildHistorySince must keep U2 at floor');
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR-2 & CR-4: order route with autoFallback=false whose primary is unavailable still prompts model_handoff and strips history on fallback candidate, and peekNextRouteCandidatePolicy never leaks explicitRouteEntrySwitch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr2-order-fallback-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const protectedValues = new Map<string, string>();
  const runtimeCalls: Array<{ connectionId: string; messages: PromptMessage[] }> = [];
  const seenApprovals: Data[] = [];
  let modelsRef: ReturnType<typeof createModels> | undefined;

  const h = makeDomainHarness(dataDir, async (execution) => {
    assert.ok(modelsRef);
    return await modelsRef.execute(execution);
  });

  modelsRef = createModels(
    h.store,
    {
      get: async (id) => protectedValues.get(id),
      set: async (id, value) => {
        protectedValues.set(id, value);
      },
      remove: async (id) => {
        protectedValues.delete(id);
      },
    },
    {
      runtimes: {
        pi: {
          tools: true,
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1' }],
          run: async (input) => {
            if (input.messages[0]?.content === 'Reply with OK.') {
              input.sent();
              input.accepted();
              return { text: 'OK' };
            }
            runtimeCalls.push({
              connectionId: input.connection.id,
              messages: structuredClone(input.messages),
            });
            input.sent();
            input.accepted();
            return { text: `ok-from-${input.connection.name}`, handle: `h-${input.connection.name}` };
          },
        },
      },
    },
  );

  h.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      seenApprovals.push(record.details as Data);
      queueMicrotask(() => {
        h.runtime.handlers['attention.respond']?.({
          requestId: `allow-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  const modelApi = async <T = Data>(command: string, input: Data = {}): Promise<T> =>
    (await modelsRef!.handlers[`models.${command}`](input)) as T;

  try {
    const connA = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderA',
      baseUrl: 'http://127.0.0.1:6321/v1',
      apiKey: 'k-a',
    });
    const connB = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderB',
      baseUrl: 'http://127.0.0.1:6322/v1',
      apiKey: 'k-b',
    });
    const connC = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'ProviderC',
      baseUrl: 'http://127.0.0.1:6323/v1',
      apiKey: 'k-c',
    });
    for (const c of [connA, connB, connC]) {
      await modelApi('saveManualModel', { connectionId: c.id, modelId: 'text-1', name: 'Text 1' });
      await modelApi('test', { connectionId: c.id, modelId: 'text-1' });
    }

    await modelApi('setHandoffPolicy', { policy: 'ask_on_cross_provider' });
    const routeBC = await modelApi<{ id: string }>('saveRoute', {
      name: 'RouteBC',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: false,
      enabled: true,
      candidates: [
        { connectionId: connB.id, modelId: 'text-1', enabled: true },
        { connectionId: connC.id, modelId: 'text-1', enabled: true },
      ],
    });

    let bot = h.domains.handlers['bots.save']({
      name: 'Order Fallback Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
      selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' },
    }) as { id: string; version: number };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    // Turn 1 succeeds on direct connA.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr2-t1',
      text: 'CONFIDENTIAL_HISTORY_ON_A',
    }) as { runId: string };
    await h.runtime.runs.wait(t1.runId);

    // CR-4: Verify peekNextRouteCandidatePolicy never treats 2nd candidate connC as eligible under ask_on_cross_provider.
    const ownedSession = h.store.get<OwnedSession>(TABLE.session, computeHarnessSessionKey(bot.id, session.id))!;
    const connBRecord = h.store.get<Connection>(TABLE.connection, connB.id)!;
    const routeSelection = { kind: 'modelRoute' as const, routeId: routeBC.id };
    const snap = resolve(h.store, routeSelection, {
      previous: ownedSession,
      handoffPolicy: 'ask_on_cross_provider',
      explicitRouteEntrySwitch: true,
      reservations: false,
    });
    const peeked = peekNextRouteCandidatePolicy({
      store: h.store,
      selection: routeSelection,
      snapshot: snap,
      baseOptions: {
        previous: ownedSession,
        handoffPolicy: 'ask_on_cross_provider',
        explicitRouteEntrySwitch: true,
        reservations: false,
      },
      availabilityOptions: {},
      approved: new Set(),
      initialDestination: `${connB.id}:1`,
      reservedDestination: undefined,
      permitted: new Set(snap.candidates.map((c) => c.key)),
      attempted: new Set([snap.picked!]),
      rejectedConnections: new Set(),
      connection: connBRecord,
      handoffPolicy: 'ask_on_cross_provider',
    });
    assert.equal(
      peeked.nextCandidate,
      undefined,
      'peekNextRouteCandidatePolicy must not pick secondary candidate as eligible when explicitRouteEntrySwitch is cleared',
    );
    assert.equal(
      peeked.hasHandoffCandidate,
      true,
      'peekNextRouteCandidatePolicy must classify secondary candidate as a needs_handoff candidate',
    );

    // CR-2: Mark primary connB authStatus='failed' while keeping it enabled in RouteBC (order + autoFallback: false),
    // then switch BOT from direct connA -> RouteBC.
    h.store.put<Connection>(TABLE.connection, { ...connBRecord, authStatus: 'failed', error: 'MODEL_AUTH_FAILED' });
    bot = h.domains.handlers['bots.save']({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'Order Fallback Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
      selection: { kind: 'modelRoute', routeId: routeBC.id },
    }) as { id: string; version: number };

    runtimeCalls.length = 0;
    seenApprovals.length = 0;
    const t2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr2-t2',
      text: 'New question after primary failed',
    }) as { runId: string };
    await h.runtime.runs.wait(t2.runId);

    assert.equal(
      seenApprovals.length,
      1,
      'order route with autoFallback=false and unavailable primary must prompt model_handoff for secondary connC',
    );
    assert.equal(runtimeCalls[0]!.connectionId, connC.id);
    assert.ok(
      !runtimeCalls[0]!.messages.some((m) => m.content.includes('CONFIDENTIAL_HISTORY_ON_A')),
      'secondary fallback connC must NOT receive prior history when primary was unavailable under autoFallback=false',
    );
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR-5: retrying a failed turn with steered companion and failing again keeps U1 and steer grouped on the latest runId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr5-retry-steer-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const captured: PromptMessage[][] = [];
  let failCode: 'MODEL_TOOL_DENIED' | 'MODEL_RATE_LIMITED' | undefined = 'MODEL_TOOL_DENIED';

  const h = makeDomainHarness(dataDir, async (execution) => {
    captured.push(structuredClone(execution.prepared.messages));
    const att = execution.attempt({ modelId: 'fake' });
    execution.phase(att, 'send_intent');
    execution.phase(att, 'accepted');
    if (failCode) {
      const code = failCode;
      execution.phase(att, 'terminal', { code, output: false });
      throw new HostError(code);
    }
    execution.phase(att, 'terminal', { output: true });
    return { text: 'OK' };
  });

  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Retry Steer Bot',
      role: 'Assistant.',
      workspacePath: wsDir,
    }) as { id: string };
    const session = h.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    // Attempt 1 fails with MODEL_TOOL_DENIED, with a persisted steered companion message.
    const t1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr5-1',
      text: 'ORIGINAL_FAILED_PROMPT',
    }) as { runId: string; messageId: string };
    await h.runtime.runs.wait(t1.runId);
    const sessRow = h.store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    h.store.put<Message>(STORE_TABLES.messages, {
      id: 'msg-cr5-steer',
      runId: t1.runId,
      botId: bot.id,
      sessionId: session.id,
      seq: sessRow.nextSeq,
      role: 'user',
      text: 'STEERED_ADDON',
      steered: true,
      createdAt: Date.now(),
    });
    h.store.put<Session>(STORE_TABLES.bot_sessions, { ...sessRow, nextSeq: sessRow.nextSeq + 1 });

    // Retry Attempt 1 -> Attempt 2 fails with MODEL_RATE_LIMITED.
    failCode = 'MODEL_RATE_LIMITED';
    const retryRun = h.domains.handlers['conversations.retry']({
      botId: bot.id,
      runId: t1.runId,
      requestId: 'req-cr5-retry',
    }) as { runId: string };
    await h.runtime.runs.wait(retryRun.runId);

    // Follow-up "Continue" must see ONE coalesced user turn + ONE bridge with latest code MODEL_RATE_LIMITED.
    failCode = undefined;
    const t3 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-cr5-continue',
      text: 'Continue',
    }) as { runId: string };
    await h.runtime.runs.wait(t3.runId);

    const msgs = captured[captured.length - 1]!;
    assertStrictAlternation(msgs);
    const nonSys = msgs.filter((m) => m.role !== 'system');
    assert.equal(
      nonSys.length,
      3,
      'original message and steer must stay grouped into one failed user turn + one bridge',
    );
    assert.match(nonSys[0]!.content, /ORIGINAL_FAILED_PROMPT/);
    assert.match(nonSys[0]!.content, /STEERED_ADDON/);
    assert.match(nonSys[1]!.content, /<tidehand_turn_status status="failed" code="MODEL_RATE_LIMITED">/);
    assert.ok(
      !nonSys[1]!.content.includes('MODEL_TOOL_DENIED'),
      'stale error code from superseded attempt must not appear',
    );
    assert.match(nonSys[2]!.content, /Continue/);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
