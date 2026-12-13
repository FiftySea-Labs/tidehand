import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Item, Models, Run } from '../../shared/host';
import { createModels } from '../models';
import { TABLE } from '../models/routes';
import { isInteractiveDelegationCall } from '../policy/run-origin';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { TOOL_CALL_NAME } from './tool-registry';
import { formatDelegationSessionTitle, resolveDelegationSessionRef } from './trusted-policy';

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

test('object_call uses isolated per-call new_ephemeral context across model switches and preserves safety boundaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-object-call-handoff-'));
  const dataDir = join(dir, 'data');
  const coordWs = join(dir, 'coord-ws');
  const specWs = join(dir, 'spec-ws');
  const inheritedWs = join(dir, 'inherited-ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(coordWs, { recursive: true });
  mkdirSync(specWs, { recursive: true });
  mkdirSync(inheritedWs, { recursive: true });

  const protectedValues = new Map<string, string>();
  const receivedPrompts: Array<{
    connectionId: string;
    sessionMode: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  const seenApprovals: Data[] = [];
  let failConnA = false;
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
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1', tools: true }],
          run: async (input) => {
            if (input.messages[0]?.content === 'Reply with OK.') {
              input.sent();
              input.accepted();
              return { text: 'OK' };
            }
            if (failConnA && input.connection.name === 'DeepSeek') {
              throw new Error('rate limit');
            }
            receivedPrompts.push({
              connectionId: input.connection.id,
              sessionMode: input.sessionMode,
              messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
            });
            input.sent();
            input.accepted();
            const lastUser = input.messages.findLast((m) => m.role === 'user')?.content ?? '';
            return { text: `reply-from-${input.connection.name} :: ${lastUser}` };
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
    // Pure helper contracts.
    const baseRun: Run = {
      id: 'run-1',
      status: 'running',
      lastSeq: 0,
      createdAt: 0,
      text: '',
      request: {
        requestId: 'req-1',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'b' },
        target: {},
      },
    };
    assert.equal(isInteractiveDelegationCall(baseRun), true);
    assert.equal(
      isInteractiveDelegationCall({
        ...baseRun,
        request: { ...baseRun.request, origin: { unattended: true } },
      }),
      false,
    );
    assert.equal(
      resolveDelegationSessionRef(
        'caller-1',
        { principalId: 'owner', scopeKey: 'owner', isIsolatedFromOwner: false },
        false,
      ),
      'caller-1',
    );
    assert.equal(
      resolveDelegationSessionRef(
        'caller-1',
        { principalId: 'owner', scopeKey: 'owner', isIsolatedFromOwner: false },
        true,
      ),
      'caller-1:unattended',
    );
    assert.equal(
      resolveDelegationSessionRef(
        'caller-1',
        { principalId: 'member-1', scopeKey: 'p:member-1', isIsolatedFromOwner: true },
        true,
      ),
      'caller-1:p:member-1:unattended',
    );
    assert.equal(formatDelegationSessionTitle('bot', 'Coordinator', false), 'Delegation · Coordinator');
    assert.equal(formatDelegationSessionTitle('bot', 'Coordinator', true), 'Delegation · Coordinator (Auto)');
    assert.equal(formatDelegationSessionTitle('flow', 'Daily Pipeline', false), 'Flow · Daily Pipeline');
    assert.equal(formatDelegationSessionTitle('flow', 'Daily Pipeline', true), 'Flow · Daily Pipeline (Auto)');

    const connA = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'DeepSeek',
      baseUrl: 'http://127.0.0.1:6131/v1',
      apiKey: 'k-ds',
    });
    const connB = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'MiniMax (CN)',
      baseUrl: 'http://127.0.0.1:6132/v1',
      apiKey: 'k-mm',
    });
    for (const c of [connA, connB]) {
      await modelApi('refreshCatalog', { connectionId: c.id });
      await modelApi('test', { connectionId: c.id, modelId: 'text-1' });
    }

    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });

    const coordinator = harness.domains.handlers['bots.save']({
      name: 'Coordinator',
      role: 'Delegates specialist tasks',
      workspacePath: coordWs,
      permissionPolicy: 'trusted',
    }) as { id: string; version: number };

    const specialist = harness.domains.handlers['bots.save']({
      name: 'Specialist',
      role: 'Handles specialist checks',
      workspacePath: specWs,
      permissionPolicy: 'trusted',
      selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' },
    }) as { id: string; version: number };

    const inheritedBot = harness.domains.handlers['bots.save']({
      name: 'Inherited Specialist',
      role: 'Inherits workspace default model',
      workspacePath: inheritedWs,
      permissionPolicy: 'trusted',
    }) as { id: string; version: number };

    const callSessionId = harness.domains.ensureSession(
      specialist.id,
      'call',
      coordinator.id,
      'Delegation · Coordinator',
    );

    // 1. Seed interactive delegation session on DeepSeek (connA).
    const seedRun = harness.runtime.runs.start({
      requestId: 'req-obj-seed-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: callSessionId },
      input: { text: 'PRIOR_DELEGATION_FACT' },
      origin: { callId: 'call-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(seedRun.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0);

    // 2. Owner explicitly changes Specialist's direct bot.selection to MiniMax (CN) (connB).
    //    Next interactive object_call runs isolated (`new_ephemeral`, `historyScope: 'none'`),
    //    never prompts model_handoff, and never carries assistant-only prior delegation blobs.
    harness.domains.handlers['bots.save']({
      id: specialist.id,
      expectedVersion: specialist.version,
      name: 'Specialist',
      role: 'Handles specialist checks',
      workspacePath: specWs,
      permissionPolicy: 'trusted',
      selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' },
    });
    receivedPrompts.length = 0;

    const switchedCall = harness.runtime.runs.start({
      requestId: 'req-obj-switch-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: callSessionId },
      input: { text: 'Run read-only preflight check' },
      origin: { callId: 'call-2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(switchedCall.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'interactive object_call with explicit direct bot.selection must not prompt');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('PRIOR_DELEGATION_FACT')),
      'interactive object_call must isolate per-call context instead of carrying assistant-only history',
    );

    // 3. Inherited specialist BOT: seed under saved default connA, switch workspace default to connB,
    //    verify interactive object_call switches cleanly with isolated per-call context.
    const inheritedCallSessionId = harness.domains.ensureSession(
      inheritedBot.id,
      'call',
      coordinator.id,
      'Delegation · Coordinator',
    );
    const inheritedSeed = harness.runtime.runs.start({
      requestId: 'req-obj-inh-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: inheritedBot.id },
      target: { sessionId: inheritedCallSessionId },
      input: { text: 'INHERITED_DELEGATION_FACT' },
      origin: { callId: 'call-inh-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(inheritedSeed.id)).status, 'succeeded');

    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    receivedPrompts.length = 0;

    const inheritedSwitched = harness.runtime.runs.start({
      requestId: 'req-obj-inh-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: inheritedBot.id },
      target: { sessionId: inheritedCallSessionId },
      input: { text: 'Follow-up after default switch' },
      origin: { callId: 'call-inh-2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(inheritedSwitched.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'interactive object_call inheriting saved direct default must not prompt');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(!receivedPrompts[0]?.messages.some((m) => m.content.includes('INHERITED_DELEGATION_FACT')));

    // 4. Under strict_always_ask, isolated per-call object_call has no owned provider session or prior history
    //    to hand off, so switching back to connA succeeds cleanly with zero leaked history.
    await modelApi('setHandoffPolicy', { policy: 'strict_always_ask' });
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });
    seenApprovals.length = 0;
    receivedPrompts.length = 0;

    const strictCall = harness.runtime.runs.start({
      requestId: 'req-obj-strict-3',
      trigger: 'object_call',
      executor: { kind: 'bot', id: inheritedBot.id },
      target: { sessionId: inheritedCallSessionId },
      input: { text: 'Strict mode delegation' },
      origin: { callId: 'call-inh-3', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(strictCall.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'ephemeral per-call object_call has no owned history to hand off');
    assert.equal(receivedPrompts[0]?.connectionId, connA.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(!receivedPrompts[0]?.messages.some((m) => m.content.includes('INHERITED_DELEGATION_FACT')));

    // 5. Reset policy to ask_on_cross_provider: unsaved automaticDefault drift on object_call
    //    runs isolated (`new_ephemeral`) and MUST NOT leak prior delegation history to the drifted provider.
    await modelApi('setHandoffPolicy', { policy: 'ask_on_cross_provider' });
    harness.store.remove(TABLE.settings, 'default');
    harness.store.remove(TABLE.settings, 'bot-default');
    const autoCallSessionId = harness.domains.ensureSession(
      inheritedBot.id,
      'call',
      `${coordinator.id}:auto-test`,
      'Delegation · Auto Test',
    );
    seenApprovals.length = 0;
    receivedPrompts.length = 0;

    const autoTurn1 = harness.runtime.runs.start({
      requestId: 'req-obj-auto-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: inheritedBot.id },
      target: { sessionId: autoCallSessionId },
      input: { text: 'PRIVATE_AUTO_DELEGATION_HISTORY' },
      origin: { callId: 'call-auto-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(autoTurn1.id)).status, 'succeeded');
    const initialAutoConnId = receivedPrompts[0]?.connectionId;
    assert.ok(initialAutoConnId);
    const otherConnId = initialAutoConnId === connA.id ? connB.id : connA.id;

    const initialConnRecord = harness.store.get<Item>(TABLE.connection, initialAutoConnId)!;
    harness.store.put(TABLE.connection, { ...initialConnRecord, authStatus: 'failed' });
    receivedPrompts.length = 0;

    const autoTurn2 = harness.runtime.runs.start({
      requestId: 'req-obj-auto-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: inheritedBot.id },
      target: { sessionId: autoCallSessionId },
      input: { text: 'Next delegation after automaticDefault drift' },
      origin: { callId: 'call-auto-2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(autoTurn2.id)).status, 'succeeded');
    assert.equal(receivedPrompts[0]?.connectionId, otherConnId);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('PRIVATE_AUTO_DELEGATION_HISTORY')),
      'automaticDefault drift on object_call must not leak prior delegation history',
    );

    // Restore connection auth status for remaining checks.
    harness.store.put(TABLE.connection, { ...initialConnRecord, authStatus: 'passed' });
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });

    // 6. Non-owner & external IM group object_call runs must NEVER set explicitModelSwitch.
    const externalGroupCallRun = harness.runtime.runs.start({
      requestId: 'req-obj-ext-group',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: callSessionId },
      input: { text: 'Group member request' },
      origin: {
        kind: 'channel',
        channelId: 'ch-1',
        chatType: 'group',
        chatId: 'grp-1',
        senderId: 'guest-1',
        isOwner: false,
      },
    });
    const externalGroupPrepared = await harness.domains.prepare(externalGroupCallRun);
    assert.equal(externalGroupPrepared.metadata?.explicitModelSwitch, undefined);
    assert.equal(externalGroupPrepared.sessionMode, 'new_ephemeral');

    // 7. Under strict_always_ask, multi-provider modelRoute fallback on isolated object_call
    //    fails over cleanly without leaking prior delegation history.
    await modelApi('setHandoffPolicy', { policy: 'strict_always_ask' });
    const route = await modelApi<{ id: string }>('saveRoute', {
      name: 'Fallback Route',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: true,
      candidates: [
        { connectionId: connA.id, modelId: 'text-1', enabled: true },
        { connectionId: connB.id, modelId: 'text-1', enabled: true },
      ],
    });
    const routeBot = harness.domains.handlers['bots.save']({
      name: 'Routed Specialist',
      role: 'Uses multi-provider fallback route',
      workspacePath: specWs,
      permissionPolicy: 'trusted',
      selection: { kind: 'modelRoute', routeId: route.id },
    }) as { id: string };
    const routeCallSessionId = harness.domains.ensureSession(
      routeBot.id,
      'call',
      coordinator.id,
      'Delegation · Coordinator',
    );
    seenApprovals.length = 0;
    failConnA = false;
    const routeTurn1 = harness.runtime.runs.start({
      requestId: 'req-obj-route-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: routeBot.id },
      target: { sessionId: routeCallSessionId },
      input: { text: 'ROUTE_INITIAL_CONTEXT' },
      origin: { callId: 'call-r1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(routeTurn1.id)).status, 'succeeded');

    failConnA = true;
    receivedPrompts.length = 0;
    const routeTurn2 = harness.runtime.runs.start({
      requestId: 'req-obj-route-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: routeBot.id },
      target: { sessionId: routeCallSessionId },
      input: { text: 'Trigger runtime fallback' },
      origin: { callId: 'call-r2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(routeTurn2.id)).status, 'succeeded');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(!receivedPrompts[0]?.messages.some((m) => m.content.includes('ROUTE_INITIAL_CONTEXT')));
    failConnA = false;
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unattended object_call isolates session ref, uses new_ephemeral without prior history, and avoids stale handoff blocks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-unattended-object-call-'));
  const dataDir = join(dir, 'data');
  const coordWs = join(dir, 'coord-ws');
  const specWs = join(dir, 'spec-ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(coordWs, { recursive: true });
  mkdirSync(specWs, { recursive: true });

  const protectedValues = new Map<string, string>();
  const receivedPrompts: Array<{
    connectionId: string;
    sessionMode: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  const seenApprovals: Data[] = [];
  let specialistIdRef = '';
  let asyncChildRunIdRef = '';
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
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1', tools: true }],
          run: async (input) => {
            if (input.messages[0]?.content === 'Reply with OK.') {
              input.sent();
              input.accepted();
              return { text: 'OK' };
            }
            const lastUser = input.messages.findLast((m) => m.role === 'user')?.content ?? '';
            receivedPrompts.push({
              connectionId: input.connection.id,
              sessionMode: input.sessionMode,
              messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
            });
            input.sent();
            input.accepted();
            if (lastUser.includes('Run daily check')) {
              await input.callTool('tc-delegate', TOOL_CALL_NAME, {
                name: 'delegate_to_bot',
                arguments: { botId: specialistIdRef, request: 'Summarize last 24h activity' },
              });
              return { text: 'daily-check-done' };
            }
            if (lastUser.includes('Webhook trigger async task')) {
              const asyncRes = (await input.callTool('tc-async', TOOL_CALL_NAME, {
                name: 'start_bot_task',
                arguments: { botId: specialistIdRef, request: 'Async unattended check' },
              })) as { childRunId?: string };
              asyncChildRunIdRef = asyncRes?.childRunId ?? '';
              return { text: 'webhook-async-done' };
            }
            return { text: `reply-from-${input.connection.name} :: ${lastUser}` };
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
      baseUrl: 'http://127.0.0.1:6141/v1',
      apiKey: 'k-ds',
    });
    const connB = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'MiniMax (CN)',
      baseUrl: 'http://127.0.0.1:6142/v1',
      apiKey: 'k-mm',
    });
    for (const c of [connA, connB]) {
      await modelApi('refreshCatalog', { connectionId: c.id });
      await modelApi('test', { connectionId: c.id, modelId: 'text-1' });
    }

    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });

    const coordinator = harness.domains.handlers['bots.save']({
      name: 'Scheduled Inspector',
      role: 'Runs daily inspections',
      workspacePath: coordWs,
      permissionPolicy: 'trusted',
    }) as { id: string };
    const specialist = harness.domains.handlers['bots.save']({
      name: 'News Bot',
      role: 'Reports news activity',
      workspacePath: specWs,
      permissionPolicy: 'trusted',
    }) as { id: string };
    specialistIdRef = specialist.id;

    // 1. Seed interactive delegation session on DeepSeek (connA) with private interactive context.
    const interactiveCallSessionId = harness.domains.ensureSession(
      specialist.id,
      'call',
      coordinator.id,
      'Delegation · Scheduled Inspector',
    );
    const seedInteractive = harness.runtime.runs.start({
      requestId: 'req-unatt-seed-interactive',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: interactiveCallSessionId },
      input: { text: 'SECRET_INTERACTIVE_DELEGATION_CONTEXT' },
      origin: { callId: 'call-i1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(seedInteractive.id)).status, 'succeeded');

    // 2. Owner changes workspace global default to MiniMax (CN) (connB).
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    seenApprovals.length = 0;
    receivedPrompts.length = 0;

    // 3. Scheduled parent run invokes `delegate_to_bot` (real object-calls.ts path) and `start_bot_task`
    //    (real bot-collab-tools.ts path). Both must land in the isolated `:unattended` session,
    //    run as `new_ephemeral` with 0 approvals, and never leak interactive delegation history.
    const schedSessionId = harness.domains.ensureSession(
      coordinator.id,
      'schedule',
      'sched-daily',
      'Schedule · Daily Check',
    );
    const schedParentRun = harness.runtime.runs.start({
      requestId: 'req-sched-parent',
      trigger: 'schedule',
      executor: { kind: 'bot', id: coordinator.id },
      target: { sessionId: schedSessionId },
      input: { instruction: 'Run daily check' },
    });
    const schedParentRes = await harness.runtime.runs.wait(schedParentRun.id);
    assert.equal(
      schedParentRes.status,
      'succeeded',
      `schedParentRes failed: ${schedParentRes.error} detail=${JSON.stringify(schedParentRes.errorDetail)}`,
    );

    const delegatedChild = harness.store
      .list<Run>('runs')
      .find(
        (r) =>
          r.request.parentRunId === schedParentRun.id &&
          r.request.trigger === 'object_call' &&
          r.request.executor.id === specialist.id &&
          !r.request.origin?.asyncTask,
      );
    assert.ok(delegatedChild, 'scheduled delegate_to_bot must spawn child object_call run');
    assert.equal(delegatedChild.status, 'succeeded');
    assert.equal(delegatedChild.request.origin?.unattended, true);
    assert.notEqual(
      delegatedChild.request.target.sessionId,
      interactiveCallSessionId,
      'unattended delegate_to_bot must not share interactive delegation session',
    );
    const delegatedSession = harness.store.get<Item & { purposeRef?: string; title?: string }>(
      'bot_sessions',
      delegatedChild.request.target.sessionId!,
    );
    assert.equal(delegatedSession?.purposeRef, `${coordinator.id}:unattended`);
    assert.equal(delegatedSession?.title, 'Delegation · Scheduled Inspector (Auto)');
    assert.equal(seenApprovals.length, 0, 'unattended delegate_to_bot after direct default change must not prompt');
    const delegatePrompt = receivedPrompts.find((p) =>
      p.messages.some((m) => m.content.includes('Summarize last 24h activity')),
    );
    assert.ok(delegatePrompt, 'expected delegated child prompt');
    assert.equal(delegatePrompt.connectionId, connB.id);
    assert.equal(delegatePrompt.sessionMode, 'new_ephemeral');
    assert.ok(
      !delegatePrompt.messages.some((m) => m.content.includes('SECRET_INTERACTIVE_DELEGATION_CONTEXT')),
      'unattended delegate_to_bot must not include interactive delegation history',
    );

    // 4. Verify `start_bot_task` from an unattended webhook `bot_message` parent also isolates
    //    to `:unattended` session and executes cleanly with 0 model_handoff prompts.
    const webhookConv = harness.domains.handlers['conversations.create']({
      botId: coordinator.id,
      title: 'Webhook Coordinator',
    }) as { id: string };
    const webhookParentRun = harness.runtime.runs.start({
      requestId: 'req-webhook-parent',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: coordinator.id },
      target: { sessionId: webhookConv.id },
      input: { text: 'Webhook trigger async task' },
      origin: { kind: 'webhook', unattended: true },
    });
    const webhookParentRes = await harness.runtime.runs.wait(webhookParentRun.id);
    assert.equal(
      webhookParentRes.status,
      'succeeded',
      `webhookParentRes failed: ${webhookParentRes.error} detail=${JSON.stringify(webhookParentRes.errorDetail)}`,
    );
    assert.ok(asyncChildRunIdRef, 'unattended start_bot_task must spawn async child run');
    const asyncResult = await harness.runtime.runs.wait(asyncChildRunIdRef);
    assert.equal(asyncResult.status, 'succeeded');
    assert.equal(asyncResult.request.target.sessionId, delegatedChild.request.target.sessionId);
    assert.equal(seenApprovals.length, 0, 'unattended start_bot_task must not prompt model_handoff');

    // 5. Defense-in-depth: even if a legacy unattended object_call targets the pre-existing interactive session
    //    (whose harness_sessions record is still bound to DeepSeek and contains a handoff note + attachment),
    //    prepare() forces new_ephemeral + historyScope='none' so it leaks 0 messages, 0 handoffNotes,
    //    0 prior attachments, and never hangs on model_handoff.
    harness.store.put('messages', {
      id: 'msg-handoff-secret',
      botId: specialist.id,
      sessionId: interactiveCallSessionId,
      seq: 90,
      role: 'system',
      kind: 'handoff',
      text: 'SECRET_HANDOFF_NOTE_DO_NOT_LEAK',
      createdAt: Date.now() - 1000,
    });
    harness.store.put('messages', {
      id: 'msg-prior-att',
      botId: specialist.id,
      sessionId: interactiveCallSessionId,
      seq: 91,
      role: 'user',
      text: 'Uploaded secret report',
      attachments: [{ id: 'att-secret-1', name: 'secret-report.txt', mimeType: 'text/plain', bytes: 42, kind: 'file' }],
      createdAt: Date.now() - 500,
    });
    receivedPrompts.length = 0;
    const legacyTargetUnattended = harness.runtime.runs.start({
      requestId: 'req-unatt-legacy-session',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: interactiveCallSessionId },
      input: { text: 'Legacy targeted unattended check' },
      origin: { unattended: true, callId: 'call-legacy-u1', caller: { kind: 'bot', id: coordinator.id } },
    });
    const legacyPrepared = await harness.domains.prepare(legacyTargetUnattended);
    assert.equal(legacyPrepared.sessionMode, 'new_ephemeral');
    assert.equal(legacyPrepared.metadata?.explicitModelSwitch, undefined);
    assert.equal(legacyPrepared.metadata?.runReadFilePaths, undefined);
    assert.ok(
      !legacyPrepared.messages.some((m) => m.content.includes('SECRET_HANDOFF_NOTE_DO_NOT_LEAK')),
      'historyScope=none must not inject prior handoffNotes into system prompt',
    );
    assert.ok(
      !legacyPrepared.messages.some((m) => m.content.includes('Earlier attachments in this session')),
      'historyScope=none must not scan prior message attachments',
    );
    assert.equal((await harness.runtime.runs.wait(legacyTargetUnattended.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0);
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('SECRET_INTERACTIVE_DELEGATION_CONTEXT')),
      'defense-in-depth: unattended object_call targeting a legacy shared session must not leak prior interactive history',
    );

    // 6. AC-UX-7 regression in the same harness: an existing owner chat session bound to connA
    //    MUST still prompt model_handoff and hide prior chat history when triggered by bot_message + webhook
    //    after the global direct default switches to connB.
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });
    const ownerChat = harness.domains.handlers['conversations.create']({
      botId: coordinator.id,
      title: 'Owner Main Chat',
    }) as { id: string };
    const chatTurn1 = harness.domains.handlers['conversations.send']({
      botId: coordinator.id,
      sessionId: ownerChat.id,
      requestId: 'req-chat-acux7-1',
      text: 'PRIVATE_OWNER_CHAT_FACT',
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(chatTurn1.runId)).status, 'succeeded');

    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    seenApprovals.length = 0;
    receivedPrompts.length = 0;
    const webhookOnExistingChat = harness.domains.handlers['conversations.send']({
      botId: coordinator.id,
      sessionId: ownerChat.id,
      requestId: 'req-chat-acux7-webhook',
      text: 'Incoming webhook ping',
      origin: { kind: 'webhook', unattended: true },
    }) as { runId: string };
    assert.equal((await harness.runtime.runs.wait(webhookOnExistingChat.runId)).status, 'succeeded');
    assert.equal(seenApprovals.length, 1, 'bot_message + webhook on existing chat must still prompt model_handoff');
    assert.equal(seenApprovals[0]?.type, 'model_handoff');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('PRIVATE_OWNER_CHAT_FACT')),
      'bot_message + webhook handoff must not leak prior owner chat history',
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: role-defaults.subagent passive fallback blocks handoff, direct subagent switch works, and Flow/group/non-owner object_call boundaries hold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-object-call-cr-'));
  const dataDir = join(dir, 'data');
  const specWs = join(dir, 'spec-ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(specWs, { recursive: true });

  const protectedValues = new Map<string, string>();
  const receivedPrompts: Array<{
    connectionId: string;
    sessionMode: string;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  const seenApprovals: Data[] = [];
  let specialistIdRef = '';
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
          catalog: async () => [{ modelId: 'text-1', name: 'Text 1', tools: true }],
          run: async (input) => {
            if (input.messages[0]?.content === 'Reply with OK.') {
              input.sent();
              input.accepted();
              return { text: 'OK' };
            }
            const lastUser = input.messages.findLast((m) => m.role === 'user')?.content ?? '';
            receivedPrompts.push({
              connectionId: input.connection.id,
              sessionMode: input.sessionMode,
              messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
            });
            input.sent();
            input.accepted();
            if (lastUser.includes('FLOW_CALL_SPECIALIST')) {
              await input.callTool('tc-flow-invoke', 'invoke_bot', {
                botId: specialistIdRef,
                stepId: 's1',
                request: lastUser.includes('SCHEDULED') ? 'Scheduled flow request' : 'Manual flow request',
              });
              return { text: 'flow-done' };
            }
            return { text: `reply-from-${input.connection.name} :: ${lastUser}` };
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
      baseUrl: 'http://127.0.0.1:6151/v1',
      apiKey: 'k-ds',
    });
    const connB = await modelApi<{ id: string }>('saveConnection', {
      kind: 'pi',
      name: 'MiniMax (CN)',
      baseUrl: 'http://127.0.0.1:6152/v1',
      apiKey: 'k-mm',
    });
    for (const c of [connA, connB]) {
      await modelApi('refreshCatalog', { connectionId: c.id });
      await modelApi('test', { connectionId: c.id, modelId: 'text-1' });
    }

    const coordinator = harness.domains.handlers['bots.save']({
      name: 'CR Coordinator',
      role: 'Delegates tasks',
      workspacePath: specWs,
      permissionPolicy: 'trusted',
    }) as { id: string };
    const specialist = harness.domains.handlers['bots.save']({
      name: 'CR Specialist',
      role: 'Handles specialist checks',
      workspacePath: specWs,
      permissionPolicy: 'trusted',
    }) as { id: string; version: number };
    specialistIdRef = specialist.id;

    // 1. P0-1a: Direct `role-defaults.subagent = DeepSeek` + workspace default direct `MiniMax (CN)`.
    //    When DeepSeek loses auth and roleRoute falls back to base MiniMax, isolated per-call object_call
    //    MUST NOT leak prior delegation history.
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    const roleV1 = await modelApi<{ version: number }>('setRoleDefault', {
      role: 'subagent',
      expectedVersion: 0,
      selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' },
    });
    const subDirectSess = harness.domains.ensureSession(
      specialist.id,
      'call',
      `${coordinator.id}:sub-direct`,
      'Delegation · Subagent Direct',
    );
    const subTurn1 = harness.runtime.runs.start({
      requestId: 'req-sub-direct-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: subDirectSess },
      input: { text: 'SECRET_SUBAGENT_DIRECT_HISTORY' },
      origin: { callId: 'c-sub-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(subTurn1.id)).status, 'succeeded');
    assert.equal(receivedPrompts.at(-1)?.connectionId, connA.id);

    const connARecord = harness.store.get<Item>(TABLE.connection, connA.id)!;
    harness.store.put(TABLE.connection, { ...connARecord, authStatus: 'failed' });
    seenApprovals.length = 0;
    receivedPrompts.length = 0;

    const subTurn2 = harness.runtime.runs.start({
      requestId: 'req-sub-direct-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: subDirectSess },
      input: { text: 'Run after subagent auth failure' },
      origin: { callId: 'c-sub-2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(subTurn2.id)).status, 'succeeded');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('SECRET_SUBAGENT_DIRECT_HISTORY')),
      'passive fallback from failed subagent slot MUST NOT leak prior delegation history',
    );

    // Restore connA auth.
    harness.store.put(TABLE.connection, { ...connARecord, authStatus: 'passed' });

    // 2. P0-1b: Multi-provider `modelRoute [DeepSeek, MiniMax]` as `role-defaults.subagent` + direct default MiniMax.
    //    When DeepSeek loses auth and roleRoute skips to MiniMax, isolated per-call object_call has 0 history leak.
    const abRoute = await modelApi<{ id: string }>('saveRoute', {
      name: 'Subagent Route AB',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: true,
      candidates: [
        { connectionId: connA.id, modelId: 'text-1', enabled: true },
        { connectionId: connB.id, modelId: 'text-1', enabled: true },
      ],
    });
    const roleV2 = await modelApi<{ version: number }>('setRoleDefault', {
      role: 'subagent',
      expectedVersion: roleV1.version,
      selection: { kind: 'modelRoute', routeId: abRoute.id },
    });
    const subRouteSess = harness.domains.ensureSession(
      specialist.id,
      'call',
      `${coordinator.id}:sub-route`,
      'Delegation · Subagent Route',
    );
    seenApprovals.length = 0;
    receivedPrompts.length = 0;
    const subRouteTurn1 = harness.runtime.runs.start({
      requestId: 'req-sub-route-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: subRouteSess },
      input: { text: 'SECRET_SUBAGENT_ROUTE_HISTORY' },
      origin: { callId: 'c-subr-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(subRouteTurn1.id)).status, 'succeeded');
    assert.equal(receivedPrompts.at(-1)?.connectionId, connA.id);

    harness.store.put(TABLE.connection, { ...connARecord, authStatus: 'failed' });
    seenApprovals.length = 0;
    receivedPrompts.length = 0;
    const subRouteTurn2 = harness.runtime.runs.start({
      requestId: 'req-sub-route-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: subRouteSess },
      input: { text: 'Run after route primary fails' },
      origin: { callId: 'c-subr-2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(subRouteTurn2.id)).status, 'succeeded');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('SECRET_SUBAGENT_ROUTE_HISTORY')),
      'subagent modelRoute fallback MUST NOT leak prior delegation history',
    );

    // Restore connA auth.
    harness.store.put(TABLE.connection, { ...connARecord, authStatus: 'passed' });

    // 3. P0-1c: Workspace default is `modelRoute`, owner explicitly switches direct `role-defaults.subagent`
    //    from DeepSeek -> MiniMax (CN). Must switch with 0 prompts and isolated per-call context.
    await modelApi('setDefault', { selection: { kind: 'modelRoute', routeId: abRoute.id } });
    const roleV3 = await modelApi<{ version: number }>('setRoleDefault', {
      role: 'subagent',
      expectedVersion: roleV2.version,
      selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' },
    });
    const subSwitchSess = harness.domains.ensureSession(
      specialist.id,
      'call',
      `${coordinator.id}:sub-switch`,
      'Delegation · Subagent Switch',
    );
    seenApprovals.length = 0;
    const subSw1 = harness.runtime.runs.start({
      requestId: 'req-sub-sw-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: subSwitchSess },
      input: { text: 'SUBAGENT_EXPLICIT_CONTEXT' },
      origin: { callId: 'c-subsw-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(subSw1.id)).status, 'succeeded');

    const roleV4 = await modelApi<{ version: number }>('setRoleDefault', {
      role: 'subagent',
      expectedVersion: roleV3.version,
      selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' },
    });
    receivedPrompts.length = 0;
    const subSw2 = harness.runtime.runs.start({
      requestId: 'req-sub-sw-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: subSwitchSess },
      input: { text: 'Follow-up after direct subagent switch' },
      origin: { callId: 'c-subsw-2', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(subSw2.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'explicit direct role-defaults.subagent switch must not prompt');
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(!receivedPrompts[0]?.messages.some((m) => m.content.includes('SUBAGENT_EXPLICIT_CONTEXT')));

    // Clear subagent slot for Flow & group/non-owner tests.
    await modelApi('setRoleDefault', { role: 'subagent', expectedVersion: roleV4.version, selection: null });
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });

    // 4. P1-4a: Real `flow_manual` -> `invoke_bot` and `schedule` Flow -> `invoke_bot`.
    const flow = harness.domains.handlers['flows.save']({
      name: 'Inspect Flow',
      goal: 'FLOW_CALL_SPECIALIST',
      steps: [
        { id: 's1', title: 'Call Specialist', kind: 'object_call', targetBotId: specialist.id, instruction: 'Go' },
      ],
      output: 'Done',
      completion: 'Done',
      permissionPolicy: 'trusted',
    }) as { id: string };

    // Seed manual Flow -> invoke_bot on connA.
    seenApprovals.length = 0;
    const manualFlow1 = harness.runtime.runs.start({
      requestId: 'req-flow-manual-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: { text: 'FLOW_CALL_SPECIALIST MANUAL' },
    });
    assert.equal((await harness.runtime.runs.wait(manualFlow1.id)).status, 'succeeded');
    const flowChild1 = harness.store
      .list<Run>('runs')
      .find((r) => r.request.parentRunId === manualFlow1.id && r.request.trigger === 'object_call');
    assert.ok(flowChild1, 'flow_manual invoke_bot must spawn object_call child');
    const manualFlowCallSess = harness.store.get<Item & { title?: string; purposeRef?: string }>(
      'bot_sessions',
      flowChild1.request.target.sessionId!,
    );
    assert.equal(manualFlowCallSess?.title, 'Flow · Inspect Flow');
    assert.equal(manualFlowCallSess?.purposeRef, flow.id);

    // Switch default direct model to connB, run manual Flow again -> 0 prompts!
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    seenApprovals.length = 0;
    const manualFlow2 = harness.runtime.runs.start({
      requestId: 'req-flow-manual-2',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: { text: 'FLOW_CALL_SPECIALIST MANUAL' },
    });
    assert.equal((await harness.runtime.runs.wait(manualFlow2.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'flow_manual -> invoke_bot after direct default switch must not prompt');

    // Run scheduled Flow -> invoke_bot -> isolated `:unattended` session with `(Auto)` title and 0 prompts!
    const schedFlow = harness.runtime.runs.start({
      requestId: 'req-flow-sched-1',
      trigger: 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: { text: 'FLOW_CALL_SPECIALIST SCHEDULED' },
    });
    assert.equal((await harness.runtime.runs.wait(schedFlow.id)).status, 'succeeded');
    const schedFlowChild = harness.store
      .list<Run>('runs')
      .find((r) => r.request.parentRunId === schedFlow.id && r.request.trigger === 'object_call');
    assert.ok(schedFlowChild, 'schedule Flow invoke_bot must spawn object_call child');
    assert.equal(schedFlowChild.request.origin?.unattended, true);
    const schedFlowCallSess = harness.store.get<Item & { title?: string; purposeRef?: string }>(
      'bot_sessions',
      schedFlowChild.request.target.sessionId!,
    );
    assert.equal(schedFlowCallSess?.purposeRef, `${flow.id}:unattended`);
    assert.equal(schedFlowCallSess?.title, 'Flow · Inspect Flow (Auto)');
    assert.equal(seenApprovals.length, 0, 'schedule Flow -> invoke_bot must not prompt model_handoff');

    // 5. P1-4b: Native group chat owner delegation (0 prompts after switch) & M18 non-owner principalId delegation (no explicitModelSwitch, new_ephemeral).
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });
    const grpCallSess = harness.domains.ensureSession(
      specialist.id,
      'call',
      `${coordinator.id}:grp-owner`,
      'Delegation · Group Owner',
    );
    const grpTurn1 = harness.runtime.runs.start({
      requestId: 'req-grp-del-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: grpCallSess },
      input: { text: 'NATIVE_GROUP_DELEGATION_CONTEXT' },
      origin: {
        isGroupChat: true,
        groupChatId: 'gc-1',
        callId: 'c-grp-1',
        caller: { kind: 'bot', id: coordinator.id },
      },
    });
    assert.equal((await harness.runtime.runs.wait(grpTurn1.id)).status, 'succeeded');

    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connB.id, modelId: 'text-1' } });
    seenApprovals.length = 0;
    const grpTurn2 = harness.runtime.runs.start({
      requestId: 'req-grp-del-2',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: grpCallSess },
      input: { text: 'Follow-up in native group' },
      origin: {
        isGroupChat: true,
        groupChatId: 'gc-1',
        callId: 'c-grp-2',
        caller: { kind: 'bot', id: coordinator.id },
      },
    });
    assert.equal((await harness.runtime.runs.wait(grpTurn2.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0, 'native group owner delegation after direct switch must not prompt');

    const memberRun = harness.runtime.runs.start({
      requestId: 'req-member-del-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: specialist.id },
      target: { sessionId: grpCallSess },
      input: { text: 'Remote member delegated request' },
      origin: { principalId: 'member-1', callId: 'c-mem-1', caller: { kind: 'bot', id: coordinator.id } },
    });
    const memberPrepared = await harness.domains.prepare(memberRun);
    assert.equal(memberPrepared.metadata?.explicitModelSwitch, undefined);
    assert.equal(memberPrepared.sessionMode, 'new_ephemeral');
    receivedPrompts.length = 0;
    assert.equal((await harness.runtime.runs.wait(memberRun.id)).status, 'succeeded');
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
