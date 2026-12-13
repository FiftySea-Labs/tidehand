import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HostError,
  type ControlActionRecord,
  type Data,
  type Execution,
  type Item,
  type ModelSelection,
  type Models,
  type Store,
} from '../../shared/host';
import { isRemoteActionAllowed } from '../../../packages/remote-protocol/src/allowlist';
import { classifyModelHandoffReason } from '../models/dispatch-handoff';
import { createModels } from '../models/index';
import { TABLE } from '../models/routes';
import { evaluateRemoteGuardrail, isHighRiskAttentionDetails } from '../remote/guardrails';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { TOOL_CALL_NAME } from './tool-registry';

function makeDomainHarness(dir: string, execute: Models['execute']) {
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
  const models: Models = { handlers: {}, execute };
  runtime.configure(domains, models);
  const scheduler = createScheduler(store, runtime, domains);
  domains.bindRuntimePorts({
    scheduleChangeHook: (scheduleId, exemptRunId) => scheduler.onExternalChange(scheduleId, exemptRunId),
  });
  runtime.resume();
  return {
    store,
    runtime,
    domains,
    scheduler,
    async cleanup() {
      scheduler.pause();
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

function memoryStore(): Store {
  const items = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    if (!items.has(name)) items.set(name, new Map());
    return items.get(name)!;
  };
  return {
    get: <T extends Item>(name: string, id: string) => structuredClone(table(name).get(id)) as T | undefined,
    list: <T extends Item>(name: string) => structuredClone([...table(name).values()]) as T[],
    put: <T extends Item>(name: string, item: T) => {
      table(name).set(item.id, structuredClone(item));
      return item;
    },
    remove: (name, id) => {
      table(name).delete(id);
    },
    transaction: (write) => write(),
  };
}

test('DEC-01: new BOTs default to workspace_auto and smooth migration upgrades only default-sandbox legacy BOTs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dec01-'));
  const customFolder = join(dir, 'custom-project');
  mkdirSync(customFolder, { recursive: true });
  try {
    const store = openWorkspace(dir);
    store.put('bots', {
      id: 'legacy-default',
      version: 1,
      name: 'Legacy Default',
      role: 'Assistant',
      workspacePath: join(dir, 'bots', 'legacy-default'),
      permissionPolicy: 'ask',
      archived: false,
    });
    store.put('bots', {
      id: 'legacy-custom',
      version: 1,
      name: 'Legacy Custom Folder',
      role: 'Coder',
      workspacePath: customFolder,
      permissionPolicy: 'ask',
      archived: false,
    });
    store.put('bots', {
      id: 'legacy-explicit-ask',
      version: 1,
      name: 'Explicit Ask',
      role: 'Strict',
      workspacePath: join(dir, 'bots', 'legacy-explicit-ask'),
      permissionPolicy: 'ask',
      permissionPolicyExplicit: true,
      archived: false,
    });
    store.put('bots', {
      id: 'legacy-family',
      version: 1,
      name: 'Family Dedicated',
      role: 'Family',
      workspacePath: join(dir, 'bots', 'legacy-family'),
      permissionPolicy: 'ask',
      dedicatedPrincipalId: 'member-1',
      archived: false,
    });

    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
    try {
      assert.equal(store.get('bots', 'legacy-default')?.permissionPolicy, 'workspace_auto');
      assert.equal(store.get('bots', 'legacy-custom')?.permissionPolicy, 'ask');
      assert.equal(store.get('bots', 'legacy-explicit-ask')?.permissionPolicy, 'ask');
      assert.equal(store.get('bots', 'legacy-family')?.permissionPolicy, 'ask');

      const created = domains.handlers['bots.save']({
        name: 'Fresh Bot',
        role: 'General helper',
      }) as { id: string; permissionPolicy: string };
      assert.equal(created.permissionPolicy, 'workspace_auto');

      const explicitAsk = domains.handlers['bots.save']({
        name: 'Careful Bot',
        role: 'Auditor',
        permissionPolicy: 'ask',
      }) as { id: string; permissionPolicy: string; permissionPolicyExplicit?: boolean };
      assert.equal(explicitAsk.permissionPolicy, 'ask');
      assert.equal(explicitAsk.permissionPolicyExplicit, true);
    } finally {
      await runtime.shutdown();
      await domains.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEC-02: explicit model switch skips model_handoff with bounded history; unsolicited cross-provider fallback still asks and supports rememberForSession', async () => {
  const store = memoryStore();
  const protectedValues = new Map<string, string>();
  const receivedPrompts: Array<{ connectionId: string; messages: Array<{ role: string; content: string }> }> = [];
  let failConnA = false;

  const models = createModels(
    store,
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
            receivedPrompts.push({
              connectionId: input.connection.id,
              messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
            });
            if (failConnA && input.connection.name === 'ProviderA') {
              throw new HostError('MODEL_UNAVAILABLE', { reason: 'Provider A down' });
            }
            input.sent();
            input.accepted();
            return { text: `ok-from-${input.connection.name}` };
          },
        },
      },
    },
  );

  const api = async <T = Data>(command: string, input: Data = {}): Promise<T> =>
    (await models.handlers['models.' + command](input)) as T;

  const connA = await api<{ id: string }>('saveConnection', {
    kind: 'pi',
    name: 'ProviderA',
    baseUrl: 'http://127.0.0.1:6101/v1',
    apiKey: 'k-a',
  });
  const connB = await api<{ id: string }>('saveConnection', {
    kind: 'pi',
    name: 'ProviderB',
    baseUrl: 'http://127.0.0.1:6102/v1',
    apiKey: 'k-b',
  });
  for (const c of [connA, connB]) {
    await api('saveManualModel', { connectionId: c.id, modelId: 'text-1', name: 'Text 1' });
    await api('test', { connectionId: c.id, modelId: 'text-1' });
  }
  const route = await api<{ id: string }>('saveRoute', {
    name: 'Fallback AB',
    kind: 'modelRoute',
    strategy: 'order',
    candidates: [
      { connectionId: connA.id, modelId: 'text-1' },
      { connectionId: connB.id, modelId: 'text-1' },
    ],
  });

  const makeExec = (
    selection: ModelSelection,
    opts: { sessionId?: string; explicitSwitch?: boolean; approve?: 'allow' | 'allow_session' } = {},
  ) => {
    const approvals: Data[] = [];
    const sessionId = opts.sessionId ?? 'sess-1';
    const exec: Execution = {
      run: {
        id: `run-${Math.random().toString(36).slice(2)}`,
        status: 'preparing',
        lastSeq: 0,
        createdAt: 100,
        text: '',
        request: {
          requestId: 'req',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId },
          input: { text: 'Current question' },
        },
      },
      prepared: {
        selection,
        sessionMode: 'resume_owned',
        sessionRef: sessionId,
        metadata: {
          handoffSystem: 'System constraints',
          ...(opts.explicitSwitch ? { explicitModelSwitch: true } : {}),
        },
        messages: [
          { role: 'system', content: 'You are a helpful assistant.' },
          { role: 'user', content: 'EARLIER_HISTORY_FACT' },
          { role: 'assistant', content: 'Noted earlier fact.' },
          { role: 'user', content: 'Current question' },
        ],
      },
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => undefined,
      delta: () => undefined,
      callTool: async () => undefined,
      ask: async (_kind, details) => {
        approvals.push(details);
        return {
          decision: 'allow',
          ...(opts.approve === 'allow_session' ? { rememberForSession: true } : {}),
        };
      },
    };
    return { exec, approvals };
  };

  // 1. Seed session on ProviderA
  const turn1 = makeExec({ kind: 'direct', connectionId: connA.id, modelId: 'text-1' });
  await models.execute(turn1.exec);
  assert.equal(turn1.approvals.length, 0);

  // 2. Explicit user model switch to ProviderB -> NO model_handoff prompt AND preserves bounded recent history
  receivedPrompts.length = 0;
  const turn2 = makeExec({ kind: 'direct', connectionId: connB.id, modelId: 'text-1' }, { explicitSwitch: true });
  await models.execute(turn2.exec);
  assert.equal(turn2.approvals.length, 0);
  assert.equal(receivedPrompts[0]?.connectionId, connB.id);
  assert.ok(receivedPrompts[0]?.messages.some((m) => m.content.includes('EARLIER_HISTORY_FACT')));

  // 3. Under strict_always_ask, cross-provider fallback prompts model_handoff with minimal history,
  //    and rememberForSession skips re-prompting on subsequent fallbacks in the same session!
  await api('setHandoffPolicy', { policy: 'strict_always_ask' });
  const session2 = 'sess-fallback';
  const seed2 = makeExec({ kind: 'modelRoute', routeId: route.id }, { sessionId: session2 });
  await models.execute(seed2.exec);
  assert.equal(seed2.approvals.length, 0);

  failConnA = true;
  receivedPrompts.length = 0;
  const fb1 = makeExec({ kind: 'modelRoute', routeId: route.id }, { sessionId: session2, approve: 'allow_session' });
  await models.execute(fb1.exec);
  assert.equal(fb1.approvals.length, 1);
  assert.equal(fb1.approvals[0].type, 'model_handoff');
  assert.equal(fb1.approvals[0].handoffReason, 'fallback');
  assert.equal(fb1.approvals[0].fromName, 'ProviderA');
  assert.equal(fb1.approvals[0].sessionApprovalEligible, true);
  assert.equal(fb1.approvals[0].riskLevel, 'low');
  const sentToB = receivedPrompts.find((p) => p.connectionId === connB.id);
  assert.ok(sentToB);
  assert.ok(!sentToB.messages.some((m) => m.content.includes('EARLIER_HISTORY_FACT')));

  // Force session target back to connA to trigger another fallback to connB in same session -> remembered!
  const sessionRecords = store.list<Item>(TABLE.session);
  const sessionRecord =
    sessionRecords.find((s) => s.connectionId === connB.id && s.id !== sessionRecords[0]?.id) ?? sessionRecords.at(-1);
  assert.ok(sessionRecord);
  store.put(TABLE.session, { ...sessionRecord, connectionId: connA.id });
  const fb2 = makeExec({ kind: 'modelRoute', routeId: route.id }, { sessionId: session2 });
  await models.execute(fb2.exec);
  assert.equal(fb2.approvals.length, 0);

  // 4. Default policy with custom route autoFallback enabled skips cross-provider fallback approval even on a brand new session
  await api('setHandoffPolicy', { policy: 'ask_on_cross_provider' });
  failConnA = false;
  const session3 = 'sess-trust-route';
  await models.execute(makeExec({ kind: 'modelRoute', routeId: route.id }, { sessionId: session3 }).exec);
  failConnA = true;
  const fb3 = makeExec({ kind: 'modelRoute', routeId: route.id }, { sessionId: session3 });
  await models.execute(fb3.exec);
  assert.equal(fb3.approvals.length, 0);

  // 5. Unattended scheduled run auto-dismisses interactive runtime ask() instead of blocking
  let askResult: Data | undefined;
  const schedModels = createModels(
    store,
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
            input.sent();
            input.accepted();
            askResult = await input.ask({ question: 'Which environment should I deploy to?' });
            return { text: 'Completed with safe default' };
          },
        },
      },
    },
  );
  const schedExec = makeExec(
    { kind: 'direct', connectionId: connB.id, modelId: 'text-1' },
    { sessionId: 'sess-sched' },
  );
  schedExec.exec.run.request.trigger = 'schedule';
  await schedModels.execute(schedExec.exec);
  assert.equal(schedExec.approvals.length, 0);
  assert.equal(askResult?.decision, 'deny');
  assert.equal(askResult?.unattended, true);
});

test('DEC-03: reversible control-plane tools direct-apply with Undo & stale conflict check; ask policy still prompts; schedule_delete stays L3', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dec03-'));
  const approvals: Data[] = [];
  let createdTaskId = '';
  let sched1Id = '';
  let sched2Id = '';
  let sched3Id = '';
  let seededMemoryId = '';

  const harness = makeDomainHarness(dir, async (execution) => {
    const attemptId = `att-${execution.run.id}`;
    const text = String(execution.run.request.input?.text ?? '');
    if (text === 'run-direct-apply') {
      const s1 = (await execution.callTool(attemptId, 'c-1', 'schedule_create', {
        name: 'Pure Create Check',
        frequency: 'daily',
        time: '08:00',
        timeZone: 'Asia/Shanghai',
        instruction: 'Send daily digest 1',
      })) as Data;
      sched1Id = String(s1.scheduleId);

      const s2 = (await execution.callTool(attemptId, 'c-2a', 'schedule_create', {
        name: 'Update Check',
        frequency: 'daily',
        time: '09:00',
        timeZone: 'Asia/Shanghai',
        instruction: 'Send daily digest 2',
      })) as Data;
      sched2Id = String(s2.scheduleId);
      await execution.callTool(attemptId, 'c-2b', TOOL_CALL_NAME, {
        name: 'schedule_update',
        arguments: { scheduleId: sched2Id, time: '10:30' },
      });

      const s3 = (await execution.callTool(attemptId, 'c-3a', 'schedule_create', {
        name: 'Toggle Check',
        frequency: 'daily',
        time: '11:00',
        timeZone: 'Asia/Shanghai',
        instruction: 'Send daily digest 3',
      })) as Data;
      sched3Id = String(s3.scheduleId);
      await execution.callTool(attemptId, 'c-3b', TOOL_CALL_NAME, {
        name: 'schedule_set_enabled',
        arguments: { scheduleId: sched3Id, enabled: false },
      });

      const taskRes = (await execution.callTool(attemptId, 'c-4', TOOL_CALL_NAME, {
        name: 'create_flow',
        arguments: {
          definition: {
            name: 'Weekly Brief',
            goal: 'Summarize updates',
            steps: [{ instruction: 'Collect updates' }, { instruction: 'Draft brief' }],
            output: 'Markdown summary',
          },
        },
      })) as Data;
      createdTaskId = String(taskRes.flowId);

      await execution.callTool(attemptId, 'c-5', TOOL_CALL_NAME, {
        name: 'forget_memory',
        arguments: { memoryId: seededMemoryId },
      });

      return { text: 'All control-plane actions applied.' };
    }
    if (text === 'run-ask-create') {
      await execution.callTool(attemptId, 'c-ask', 'schedule_create', {
        name: 'Ask Schedule',
        frequency: 'daily',
        time: '08:00',
        timeZone: 'Asia/Shanghai',
        instruction: 'Check status',
      });
      return { text: 'Asked and created.' };
    }
    return { text: 'ok' };
  });

  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      approvals.push(record.details as Data);
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
          requestId: `allow-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Ops Bot',
      role: 'Operator',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    const mem = harness.domains.handlers['memory.save']({
      botId: bot.id,
      text: 'Prefers concise bullet lists',
    }) as { id: string };
    seededMemoryId = mem.id;

    const msg = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-dec03-1',
      text: 'run-direct-apply',
    }) as { runId: string; sessionId: string };
    const run = await harness.runtime.runs.wait(msg.runId);
    assert.equal(run.status, 'succeeded');
    assert.equal(approvals.length, 0);

    const actions = harness.domains.handlers['controlActions.list']({
      botId: bot.id,
      sessionId: msg.sessionId,
    }) as ControlActionRecord[];
    assert.equal(actions.length, 7);

    const forgetAction = actions.find((a) => a.kind === 'forget_memory')!;
    const taskAction = actions.find((a) => a.kind === 'create_flow')!;
    const create1Action = actions.find((a) => a.kind === 'schedule_create' && a.targetId === sched1Id)!;
    const create2Action = actions.find((a) => a.kind === 'schedule_create' && a.targetId === sched2Id)!;
    const update2Action = actions.find((a) => a.kind === 'schedule_update' && a.targetId === sched2Id)!;
    const toggle3Action = actions.find((a) => a.kind === 'schedule_set_enabled' && a.targetId === sched3Id)!;

    harness.domains.handlers['controlActions.undo']({ actionId: forgetAction.id });
    assert.equal(harness.store.get('memories', seededMemoryId)?.enabled, true);

    harness.domains.handlers['controlActions.undo']({ actionId: taskAction.id });
    assert.equal(harness.store.get('flows', createdTaskId)?.archived, true);

    // Pure schedule_create undo soft-deletes and disables the untouched schedule
    harness.domains.handlers['controlActions.undo']({ actionId: create1Action.id });
    assert.equal(harness.store.get('schedules', sched1Id)?.deleted, true);
    assert.equal(harness.store.get('schedules', sched1Id)?.enabled, false);

    // Stale schedule_create (subsequently modified by update2) MUST throw CONTROL_ACTION_STALE
    assert.throws(
      () => harness.domains.handlers['controlActions.undo']({ actionId: create2Action.id }),
      (err: unknown) => err instanceof HostError && err.code === 'CONTROL_ACTION_STALE',
    );

    // Latest schedule_update undo restores original time
    harness.domains.handlers['controlActions.undo']({ actionId: update2Action.id });
    assert.equal(harness.store.get('schedules', sched2Id)?.time, '09:00');

    // Latest schedule_set_enabled undo restores enabled: true
    harness.domains.handlers['controlActions.undo']({ actionId: toggle3Action.id });
    assert.equal(harness.store.get('schedules', sched3Id)?.enabled, true);

    const askBot = harness.domains.handlers['bots.save']({
      name: 'Strict Bot',
      role: 'Strict',
      permissionPolicy: 'ask',
    }) as { id: string };
    const askMsg = harness.domains.handlers['conversations.send']({
      botId: askBot.id,
      requestId: 'req-dec03-ask',
      text: 'run-ask-create',
    }) as { runId: string };
    const askRun = await harness.runtime.runs.wait(askMsg.runId);
    assert.equal(askRun.status, 'succeeded');
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].toolName, 'schedule_create');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEC-04: persistent approval rules save/match/revoke across sessions and remote guardrails reject rememberRule & approvalRules.*', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dec04-'));
  let approvalCount = 0;

  const harness = makeDomainHarness(dir, async (execution) => {
    const attemptId = `att-${execution.run.id}`;
    if (execution.run.request.executor.kind === 'bot') {
      const targetTaskId = String(execution.run.request.input?.text ?? '');
      await execution.callTool(attemptId, 'c-inv', 'invoke_flow', { flowId: targetTaskId, input: {} });
      return { text: 'Delegated task done.' };
    }
    return { text: 'Child task output.' };
  });

  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      approvalCount++;
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
          requestId: `rule-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
          rememberRule: approvalCount === 1,
        });
      });
    },
  });

  try {
    const childTask = harness.domains.handlers['flows.save']({
      definition: { name: 'Helper Task', goal: 'Run check', steps: ['Do it'], output: 'Text' },
    }) as { id: string };
    const bot = harness.domains.handlers['bots.save']({
      name: 'Coordinator Bot',
      role: 'Coordinator',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    const s1 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-rule-1',
      text: childTask.id,
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(s1.runId)).status, 'succeeded');
    assert.equal(approvalCount, 1);

    const rules = harness.domains.handlers['approvalRules.list']({}) as Array<{ id: string; scopeKey: string }>;
    assert.equal(rules.length, 1);
    assert.equal(rules[0].scopeKey, `object_call:flow:${childTask.id}`);

    const s2 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-rule-2',
      text: childTask.id,
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(s2.runId)).status, 'succeeded');
    assert.equal(approvalCount, 1);

    harness.domains.handlers['approvalRules.delete']({ id: rules[0].id });
    assert.equal((harness.domains.handlers['approvalRules.list']({}) as unknown[]).length, 0);

    const s3 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-rule-3',
      text: childTask.id,
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(s3.runId)).status, 'succeeded');
    assert.equal(approvalCount, 2);

    assert.equal(isRemoteActionAllowed('controlActions.list'), true);
    assert.equal(isRemoteActionAllowed('controlActions.undo'), true);
    assert.equal(isRemoteActionAllowed('approvalRules.list'), false);
    assert.equal(isRemoteActionAllowed('approvalRules.delete'), false);

    const guardrailCheck = evaluateRemoteGuardrail(
      harness.store,
      'attention.respond',
      { attentionId: 'a1', expectedVersion: 1, decision: 'allow', rememberRule: true },
      { deviceId: 'dev-1', deviceName: 'iPhone', role: 'owner', ownerPrincipalId: 'owner' } as never,
    );
    assert.equal(guardrailCheck.allowed, false);
    if (!guardrailCheck.allowed) assert.equal(guardrailCheck.code, 'REMOTE_PRIVILEGE_REQUIRED');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Security fixes: external IM group Owner workspace reads force owner_dm_only approval (writes disabled) and riskLevel drives mobile high-risk classification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sec-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'note.txt'), 'hello', 'utf8');

  const seenApprovals: Data[] = [];
  let writeBlocked = false;

  const harness = makeDomainHarness(dataDir, async (execution) => {
    const attemptId = `att-${execution.run.id}`;
    const text = String(execution.run.request.input?.text ?? '');
    if (text === 'group-read') {
      try {
        await execution.callTool(attemptId, 'c-gw', 'write_file', {
          path: 'note.txt',
          content: 'edited from group',
        });
      } catch (err) {
        if (err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE') {
          writeBlocked = true;
        }
      }
      const res = (await execution.callTool(attemptId, 'c-gr', 'read_file', {
        path: 'note.txt',
      })) as Data;
      return { text: `read:${String(res.text ?? '')}` };
    }
    return { text: 'ok' };
  });

  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      seenApprovals.push(record.details as Data);
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
          requestId: `allow-${record.id}`,
          attentionId: record.id,
          expectedVersion: record.version,
          decision: 'allow',
        });
      });
    },
  });

  try {
    const bot = harness.domains.handlers['bots.save']({
      name: 'Trusted Bot',
      role: 'Editor',
      workspacePath: wsDir,
      permissionPolicy: 'trusted',
    }) as { id: string };

    const groupSession = harness.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Group Chat',
    }) as { id: string };
    const groupSend = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: groupSession.id,
      requestId: 'req-group-read',
      text: 'group-read',
      origin: {
        kind: 'channel',
        channelId: 'ch-1',
        platform: 'feishu',
        chatId: 'oc_group_1',
        chatType: 'group',
        senderId: 'ou_owner',
        isOwner: true,
      },
    }) as { runId: string };
    const settledGroup = await harness.runtime.runs.wait(groupSend.runId);
    assert.equal(settledGroup.status, 'succeeded');
    assert.equal(writeBlocked, true);
    assert.equal(seenApprovals.length, 1);
    assert.equal(seenApprovals[0].toolName, 'read_file');
    assert.equal(seenApprovals[0].approvalRoute, 'owner_dm_only');
    assert.equal(seenApprovals[0].reason, 'EXTERNAL_GROUP_WORKSPACE_READ');
    assert.notEqual(seenApprovals[0].sessionApprovalEligible, true);

    assert.equal(isHighRiskAttentionDetails({ toolName: 'write_file', riskLevel: 'low', destructive: false }), false);
    assert.equal(
      isHighRiskAttentionDetails({ toolName: 'write_file', riskLevel: 'medium', destructive: false }),
      false,
    );
    assert.equal(
      isHighRiskAttentionDetails({ toolName: 'schedule_delete', riskLevel: 'high', destructive: true }),
      true,
    );
    assert.equal(isHighRiskAttentionDetails({ toolName: 'run_shell', shellRisk: 'dangerous_blocked' }), true);
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-UX-7 & AC-UX-8: inherited workspace default direct model switch skips model_handoff with bounded history, and strict_always_ask reports provider_change with fromName', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-default-model-handoff-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const protectedValues = new Map<string, string>();
  const receivedPrompts: Array<{ connectionId: string; messages: Array<{ role: string; content: string }> }> = [];
  const seenApprovals: Data[] = [];
  let modelsRef: ReturnType<typeof createModels> | undefined;

  const harness = makeDomainHarness(dataDir, async (execution) => {
    assert.ok(modelsRef, 'models runtime must be initialized before run execution');
    return await modelsRef.execute(execution);
  });

  modelsRef = createModels(
    harness.store,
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
            receivedPrompts.push({
              connectionId: input.connection.id,
              messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
            });
            input.sent();
            input.accepted();
            return { text: `reply-from-${input.connection.name}` };
          },
        },
      },
    },
  );

  harness.runtime.onAttention({
    onCreated: (record) => {
      if (record.kind !== 'approval') return;
      seenApprovals.push(record.details as Data);
      queueMicrotask(() => {
        harness.runtime.handlers['attention.respond']?.({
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
      name: 'DeepSeek',
      baseUrl: 'http://127.0.0.1:6121/v1',
      apiKey: 'k-ds',
    });
    const connB = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'MiniMax (CN)',
      baseUrl: 'http://127.0.0.1:6122/v1',
      apiKey: 'k-mm',
    });
    for (const c of [connA, connB]) {
      await modelApi('saveManualModel', { connectionId: c.id, modelId: 'text-1', name: 'Text 1' });
      await modelApi('test', { connectionId: c.id, modelId: 'text-1' });
    }

    // 1. Set workspace global default model to DeepSeek and create a BOT that inherits global default.
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });
    const bot = harness.domains.handlers['bots.save']({
      name: 'Inherited Default Bot',
      role: 'Assistant',
      workspacePath: wsDir,
    }) as { id: string };
    const session = harness.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'main',
    }) as { id: string };

    const turn1 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-default-turn-1',
      text: 'EARLIER_DEFAULT_MODEL_CONTEXT',
    }) as { runId: string };
    const res1 = await harness.runtime.runs.wait(turn1.runId);
    assert.equal(res1.status, 'succeeded');
    assert.equal(seenApprovals.length, 0);

    // 2. Owner changes workspace global default to MiniMax (CN) direct model and sends a normal message.
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    receivedPrompts.length = 0;

    const turn2 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-default-turn-2',
      text: 'What does odd mean?',
    }) as { runId: string };
    const res2 = await harness.runtime.runs.wait(turn2.runId);
    assert.equal(res2.status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'inherited workspace default direct switch must not prompt model_handoff');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.ok(
      receivedPrompts[0]?.messages.some((m) => m.content.includes('EARLIER_DEFAULT_MODEL_CONTEXT')),
      'inherited workspace default direct switch should preserve bounded recent history',
    );

    // 3. Under strict_always_ask, switching workspace default back still prompts with accurate provider_change metadata.
    await modelApi('setHandoffPolicy', { policy: 'strict_always_ask' });
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });

    const turn3 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-default-turn-3',
      text: 'Switch back under strict mode',
    }) as { runId: string };
    const res3 = await harness.runtime.runs.wait(turn3.runId);
    assert.equal(res3.status, 'succeeded');
    assert.equal(seenApprovals.length, 1);
    assert.equal(seenApprovals[0].type, 'model_handoff');
    assert.equal(seenApprovals[0].handoffReason, 'provider_change');
    assert.equal(seenApprovals[0].from, connB.id);
    assert.equal(seenApprovals[0].fromName, 'MiniMax (CN)');

    // 4. Reset to default ask_on_cross_provider: unattended webhook on trigger='bot_message' MUST NOT bypass model_handoff
    //    or leak prior conversation history when global default switches providers.
    await modelApi('setHandoffPolicy', { policy: 'ask_on_cross_provider' });
    seenApprovals.length = 0;
    receivedPrompts.length = 0;
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });

    const webhookTurn = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'req-webhook-unattended',
      text: 'External webhook event',
      origin: { kind: 'webhook', unattended: true },
    }) as { runId: string };
    const webhookRes = await harness.runtime.runs.wait(webhookTurn.runId);
    assert.equal(webhookRes.status, 'succeeded');
    assert.equal(seenApprovals.length, 1, 'unattended webhook must still prompt model_handoff');
    assert.equal(seenApprovals[0].type, 'model_handoff');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('EARLIER_DEFAULT_MODEL_CONTEXT')),
      'unattended webhook handoff must NOT leak prior owner conversation history',
    );

    // 5. Native group chat: owner inheriting saved default direct model switches without model_handoff.
    seenApprovals.length = 0;
    receivedPrompts.length = 0;
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });
    const groupChat = harness.domains.handlers['groupChats.save']({
      name: 'Default Model Group',
      memberBotIds: [bot.id],
    }) as { id: string };
    const gcTurn1 = harness.domains.handlers['groupChats.send']({
      groupChatId: groupChat.id,
      requestId: 'req-gc-turn-1',
      text: 'GROUP_EARLIER_CONTEXT',
    }) as { groupSessionId: string; runIds: string[] };
    for (const runId of gcTurn1.runIds) {
      assert.equal((await harness.runtime.runs.wait(runId)).status, 'succeeded');
    }
    assert.equal(seenApprovals.length, 0);

    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    receivedPrompts.length = 0;
    const gcTurn2 = harness.domains.handlers['groupChats.send']({
      groupChatId: groupChat.id,
      groupSessionId: gcTurn1.groupSessionId,
      requestId: 'req-gc-turn-2',
      text: 'Follow up after global default switch',
    }) as { runIds: string[] };
    for (const runId of gcTurn2.runIds) {
      assert.equal((await harness.runtime.runs.wait(runId)).status, 'succeeded');
    }
    assert.equal(seenApprovals.length, 0, 'owner native group chat inheriting saved default must skip model_handoff');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);

    // 6. Without an explicitly saved default, automaticDefault drifting after auth failure MUST still prompt model_handoff
    //    and MUST NOT leak prior conversation history.
    harness.store.remove(TABLE.settings, 'default');
    harness.store.remove(TABLE.settings, 'bot-default');
    const autoSession = harness.domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'auto-default-session',
    }) as { id: string };
    seenApprovals.length = 0;
    receivedPrompts.length = 0;

    const autoTurn1 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: autoSession.id,
      requestId: 'req-auto-1',
      text: 'PRIVATE_AUTO_DEFAULT_HISTORY',
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(autoTurn1.runId)).status, 'succeeded');
    const initialAutoConnId = receivedPrompts[0]?.connectionId;
    assert.ok(initialAutoConnId);
    const otherConnId = initialAutoConnId === connA.id ? connB.id : connA.id;

    // Simulate the initial automaticDefault connection losing auth so automaticDefault silently drifts.
    const initialConnRecord = harness.store.get<Item>(TABLE.connection, initialAutoConnId)!;
    harness.store.put(TABLE.connection, { ...initialConnRecord, authStatus: 'failed' });
    receivedPrompts.length = 0;

    const autoTurn2 = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: autoSession.id,
      requestId: 'req-auto-2',
      text: 'Next turn after automaticDefault drift',
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(autoTurn2.runId)).status, 'succeeded');
    assert.equal(seenApprovals.length, 1, 'silent automaticDefault provider drift MUST prompt model_handoff');
    assert.equal(seenApprovals[0].type, 'model_handoff');
    assert.equal(receivedPrompts[0]?.connectionId, otherConnId);
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('PRIVATE_AUTO_DEFAULT_HISTORY')),
      'automaticDefault drift handoff MUST NOT send prior history to the new provider',
    );

    // 7. classifyModelHandoffReason distinguishes healthy non-order routing from genuine fallbacks.
    const effectiveCandidates = [
      { connectionId: connA.id, modelId: 'text-1', enabled: true },
      { connectionId: connB.id, modelId: 'text-1', enabled: true },
    ];
    assert.equal(
      classifyModelHandoffReason({
        attemptedCount: 1,
        selectionKind: 'modelRoute',
        effectiveCandidates,
        snapshotCandidates: [
          {
            connectionId: connA.id,
            modelId: 'text-1',
            status: 'eligible',
            key: JSON.stringify([connA.id, 'text-1']),
            weight: 1,
          },
          {
            connectionId: connB.id,
            modelId: 'text-1',
            status: 'needs_handoff',
            key: JSON.stringify([connB.id, 'text-1']),
            weight: 1,
          },
        ],
        targetConnectionId: connB.id,
      }),
      'provider_change',
      'healthy non-order route selection must be classified as provider_change, not fallback',
    );
    assert.equal(
      classifyModelHandoffReason({
        attemptedCount: 1,
        selectionKind: 'modelRoute',
        effectiveCandidates,
        snapshotCandidates: [
          {
            connectionId: connA.id,
            modelId: 'text-1',
            status: 'ineligible',
            reason: 'MODEL_QUOTA_EXHAUSTED',
            key: JSON.stringify([connA.id, 'text-1']),
            weight: 1,
          },
          {
            connectionId: connB.id,
            modelId: 'text-1',
            status: 'needs_handoff',
            key: JSON.stringify([connB.id, 'text-1']),
            weight: 1,
          },
        ],
        targetConnectionId: connB.id,
      }),
      'fallback',
      'preflight skip of an ineligible primary candidate must be classified as fallback',
    );
    assert.equal(
      classifyModelHandoffReason({
        attemptedCount: 2,
        selectionKind: 'modelRoute',
        effectiveCandidates,
        targetConnectionId: connB.id,
      }),
      'fallback',
      'runtime failover after attempt 1 must be classified as fallback',
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
