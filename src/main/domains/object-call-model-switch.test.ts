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
import { resolveDelegationSessionRef } from './trusted-policy';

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

test('object_call explicit direct model switches avoid false model_handoff while preserving safety boundaries', async () => {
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
    //    Next interactive object_call must NOT prompt model_handoff and should preserve bounded history.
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
    assert.ok(
      receivedPrompts[0]?.messages.some((m) => m.content.includes('PRIOR_DELEGATION_FACT')),
      'interactive direct switch on object_call should carry bounded delegation history',
    );

    // 3. Inherited specialist BOT: seed under saved default connA, switch workspace default to connB,
    //    verify interactive object_call switches without model_handoff.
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
    assert.ok(receivedPrompts[0]?.messages.some((m) => m.content.includes('INHERITED_DELEGATION_FACT')));

    // 4. strict_always_ask MUST still prompt model_handoff on interactive object_call with provider_change metadata.
    await modelApi('setHandoffPolicy', { policy: 'strict_always_ask' });
    await modelApi('setDefault', { selection: { kind: 'direct', connectionId: connA.id, modelId: 'text-1' } });
    seenApprovals.length = 0;

    const strictCall = harness.runtime.runs.start({
      requestId: 'req-obj-strict-3',
      trigger: 'object_call',
      executor: { kind: 'bot', id: inheritedBot.id },
      target: { sessionId: inheritedCallSessionId },
      input: { text: 'Strict mode delegation' },
      origin: { callId: 'call-inh-3', caller: { kind: 'bot', id: coordinator.id } },
    });
    assert.equal((await harness.runtime.runs.wait(strictCall.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 1, 'strict_always_ask must still prompt model_handoff on object_call');
    assert.equal(seenApprovals[0]?.type, 'model_handoff');
    assert.equal(seenApprovals[0]?.handoffReason, 'provider_change');
    assert.equal(seenApprovals[0]?.fromName, 'MiniMax (CN)');

    // 5. Reset policy to ask_on_cross_provider: unsaved automaticDefault drift MUST still prompt
    //    and MUST NOT leak prior delegation history to the drifted provider.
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
    assert.equal(seenApprovals.length, 1, 'unsaved automaticDefault drift on object_call must still prompt');
    assert.equal(seenApprovals[0]?.type, 'model_handoff');
    assert.equal(receivedPrompts[0]?.connectionId, otherConnId);
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('PRIVATE_AUTO_DELEGATION_HISTORY')),
      'automaticDefault drift handoff must not leak prior delegation history',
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

    // 7. Multi-provider modelRoute fallback on interactive object_call MUST still prompt model_handoff (fallback).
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
    assert.equal(seenApprovals.length, 1, 'runtime route fallback on object_call must still prompt model_handoff');
    assert.equal(seenApprovals[0]?.handoffReason, 'fallback');
    assert.equal(seenApprovals[0]?.fromName, 'DeepSeek');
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
    const delegatedSession = harness.store.get<Item & { purposeRef?: string }>(
      'bot_sessions',
      delegatedChild.request.target.sessionId!,
    );
    assert.equal(delegatedSession?.purposeRef, `${coordinator.id}:unattended`);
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
    //    (whose harness_sessions record is still bound to DeepSeek), prepare() forces new_ephemeral + historyScope='none'
    //    so it neither leaks interactive history nor hangs on model_handoff.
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
    assert.equal((await harness.runtime.runs.wait(legacyTargetUnattended.id)).status, 'succeeded');
    assert.equal(seenApprovals.length, 0);
    assert.equal(receivedPrompts[0]?.connectionId, connB.id);
    assert.equal(receivedPrompts[0]?.sessionMode, 'new_ephemeral');
    assert.ok(
      !receivedPrompts[0]?.messages.some((m) => m.content.includes('SECRET_INTERACTIVE_DELEGATION_CONTEXT')),
      'defense-in-depth: unattended object_call targeting a legacy shared session must not leak prior interactive history',
    );
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
