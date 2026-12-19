import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Data, Models, Run } from '../../shared/host';
import { firstIntent, buildHeuristicBlueprint, type FirstTaskReceipt } from '../../shared/onboarding';

import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from '../runtime/runs';
import { createDomains } from './index';
import { createOnboardingDomain, type OnboardingDomainPorts } from './onboarding';
import { firstTaskModels, startFirstTask } from './onboarding-first-task';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'th-first-task-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const requests: Parameters<Models['execute']>[0][] = [];
  const models: Models = {
    handlers: {},
    async execute(input) {
      requests.push(input);
      return { text: 'A real test reply.' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ports: OnboardingDomainPorts = {
    store,
    models,
    probeColdStart: async () => ({
      candidates: [],
      detectedLocalReadyCount: 0,
      localImportCount: 0,
      localImportSources: [],
      probedAt: Date.now(),
    }),
    saveBot: (input) => domains.handlers['bots.save']!(input) as Data,
    saveFlow: (input) => domains.handlers['flows.save']!(input) as Data,
    sendMessage: (input) => domains.handlers['conversations.send']!(input) as Data,
    saveSchedule: () => assert.fail('Must not schedule a draft'),
  };
  const domain = createOnboardingDomain(ports);
  function connect() {
    store.put('model_connections', {
      id: 'source',
      version: 1,
      name: 'Local test',
      kind: 'pi',
      enabled: true,
      identityEpoch: 2,
    });
    store.put('models', {
      id: 'source:gpt-test',
      connectionId: 'source',
      modelId: 'gpt-test',
      version: 1,
      name: 'Test',
      identityEpoch: 2,
      available: true,
      configured: true,
    });
    return firstTaskModels(store)[0]!;
  }
  return { domain, ports, requests, store, runtime, connect };
}

test('report requests stay one-time unless creation or recurrence is explicit', () => {
  assert.equal(firstIntent('整理一份周报'), 'once');
  assert.equal(firstIntent('Write my weekly report'), 'once');
  assert.equal(firstIntent('每周五整理工作记录'), 'flow');
  assert.equal(firstIntent('Create a workflow to check invoices'), 'flow');
  assert.equal(firstIntent('创建一个周报助手'), 'bot');
  assert.equal(firstIntent('Build a bot for team updates'), 'bot');
});

test('first task submits once and strictly limits the first turn to the supplied text', async (t) => {
  const { connect, domain, requests, runtime, store } = fixture(t);
  const model = connect();
  assert.equal(model.unverified, true);
  const input = { ...model, requestId: 'first-1', prompt: 'Write a weekly report with these notes', language: 'en' };
  const start = domain.handlers['onboarding.startTask']!;
  const receipt = start(input) as FirstTaskReceipt;
  assert.deepEqual(start(input), receipt);
  assert.throws(() => start({ ...input, prompt: 'different message' }), /REQUEST_CONFLICT/);
  assert.throws(() => start({ ...input, requestId: 'another' }), /REQUEST_CONFLICT/);
  const run = await runtime.runs.wait(receipt.runId);
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
  assert.equal(requests.length, 1);
  assert.equal(store.list('bots').length, 1);
  assert.equal(store.list('conversation_requests').length, 1);
  assert.equal(store.list('schedules').length, 0);
  const { prepared } = requests[0]!;
  assert.deepEqual(prepared.tools, []);
  assert.equal(prepared.metadata?.toolExecutionMode, 'host_controlled_strict');
  assert.equal(prepared.metadata?.allowWebSearch, false);
  assert.equal(prepared.metadata?.allowShell, false);
  assert.equal(prepared.messages.length, 2);
  assert.deepEqual(prepared.messages[1], { role: 'user', content: input.prompt });
  assert.deepEqual(store.get<Run>('runs', receipt.runId)?.request.modelOverride, {
    kind: 'direct',
    connectionId: model.connectionId,
    modelId: model.modelId,
  });
  assert.deepEqual(start(input), receipt);
});

test('missing or stale consent and submission failures create no orphan BOT', (t) => {
  const { store, connect, ports } = fixture(t);
  const input = { prompt: 'Example', requestId: 'first-2' };
  assert.throws(() => startFirstTask(ports, input), /MODEL_SELECTION_REQUIRED/);
  const model = connect();
  assert.throws(() => startFirstTask(ports, { ...input, ...model, identityEpoch: 1 }), /MODEL_SELECTION_REQUIRED/);
  assert.throws(() => startFirstTask(ports, { ...input, ...model, origin: { kind: 'remote' } }), /ACTION_UNAVAILABLE/);
  assert.throws(
    () =>
      startFirstTask(
        {
          ...ports,
          sendMessage: () => {
            throw new Error('submit failure');
          },
        },
        { ...input, ...model },
      ),
    /submit failure/,
  );
  assert.equal(store.list('bots').length, 0);
  assert.equal(store.list('runs').length, 0);
  assert.equal(store.list('onboarding_tasks').length, 0);
});

test('offline and save-only blueprint commits never dispatch the detected task or a schedule', (t) => {
  const { domain, store, connect } = fixture(t);
  const blueprint = buildHeuristicBlueprint('Create a writing bot', 'en', 'bot');
  blueprint.detectedInitialTask = 'Write a draft';
  blueprint.bot.optionalSchedule = {
    enabled: true,
    label: 'Weekly',
    cron: '0 17 * * 5',
    prompt: 'Write a weekly report',
  };
  // Even without draftOnly, zero-model store must never create a schedule or dispatch initialPrompt.
  const first = domain.commitBlueprint({ blueprint, runInitialTask: true });
  assert.equal(first.initialPrompt, undefined);
  assert.equal(first.scheduleId, undefined);
  const flowBlueprint = buildHeuristicBlueprint('Every Friday compile notes', 'en', 'flow');
  flowBlueprint.flow!.optionalSchedule = {
    enabled: true,
    label: 'Weekly',
    cron: '0 17 * * 5',
  };
  const firstFlow = domain.commitBlueprint({ blueprint: flowBlueprint, runInitialTask: true });
  assert.equal(firstFlow.scheduleId, undefined);

  connect();
  blueprint.bot.name = 'Draft two';
  const second = domain.commitBlueprint({ blueprint, draftOnly: true, runInitialTask: true });
  assert.equal(second.initialPrompt, undefined);
  assert.equal(store.list('schedules').length, 0);
  assert.equal(store.list('runs').length, 0);
});

test('selected non-default model is persisted on created BOT, Flow, and Schedule', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-first-model-persist-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const savedSchedules: Data[] = [];
  const models: Models = {
    handlers: {},
    async execute() {
      return { text: 'ok' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.put('model_connections', {
    id: 'conn-a',
    version: 1,
    name: 'Paid A',
    kind: 'pi',
    enabled: true,
    identityEpoch: 1,
  });
  store.put('models', {
    id: 'conn-a:model-a',
    connectionId: 'conn-a',
    modelId: 'model-a',
    version: 1,
    name: 'Model A',
    identityEpoch: 1,
    available: true,
    configured: true,
  });
  store.put('model_connections', {
    id: 'conn-b',
    version: 1,
    name: 'Local B',
    kind: 'pi',
    enabled: true,
    identityEpoch: 4,
  });
  store.put('models', {
    id: 'conn-b:model-b',
    connectionId: 'conn-b',
    modelId: 'model-b',
    version: 1,
    name: 'Model B',
    identityEpoch: 4,
    available: true,
    configured: true,
  });
  store.put('settings', {
    id: 'default_model_selection',
    bot: { kind: 'direct', connectionId: 'conn-a', modelId: 'model-a' },
  });

  const modelB = firstTaskModels(store).find((m) => m.connectionId === 'conn-b')!;
  assert.ok(modelB);

  const domain = createOnboardingDomain({
    store,
    models,
    probeColdStart: async () => ({
      candidates: [],
      detectedLocalReadyCount: 0,
      localImportCount: 0,
      localImportSources: [],
      probedAt: Date.now(),
    }),
    saveBot: (input) => domains.handlers['bots.save']!(input) as Data,
    saveFlow: (input) => domains.handlers['flows.save']!(input) as Data,
    sendMessage: (input) => domains.handlers['conversations.send']!(input) as Data,
    saveSchedule: (input) => {
      savedSchedules.push(input);
      return { id: `sched-${savedSchedules.length}` };
    },
  });

  // 1. First task saves selection on the BOT itself (not just session/run).
  const receipt = domain.handlers['onboarding.startTask']!({
    ...modelB,
    requestId: 'persist-1',
    prompt: 'Summarize my notes',
    language: 'en',
  }) as FirstTaskReceipt;
  const createdBot = store.get<{ id: string; selection?: unknown }>('bots', receipt.botId);
  assert.deepEqual(createdBot?.selection, { kind: 'direct', connectionId: 'conn-b', modelId: 'model-b' });

  // 2. Commit BOT blueprint with monthly schedule preserves model B and monthly cadence.
  const botBlueprint = buildHeuristicBlueprint('Monthly finance review bot', 'en', 'bot');
  botBlueprint.bot.optionalSchedule = {
    enabled: true,
    label: 'Monthly 1st',
    cron: '0 9 1 * *',
    prompt: 'Review budget',
  };
  const committedBot = domain.commitBlueprint({ blueprint: botBlueprint, ...modelB });
  const savedBlueprintBot = store.get<{ id: string; selection?: unknown }>('bots', committedBot.id);
  assert.deepEqual(savedBlueprintBot?.selection, { kind: 'direct', connectionId: 'conn-b', modelId: 'model-b' });
  assert.equal(savedSchedules[0]?.frequency, 'monthly');
  assert.equal(savedSchedules[0]?.dayOfMonth, 1);
  assert.equal(savedSchedules[0]?.time, '09:00');
  assert.deepEqual(savedSchedules[0]?.modelOverride, { kind: 'direct', connectionId: 'conn-b', modelId: 'model-b' });

  // 3. Commit Flow blueprint with multi-weekday schedule preserves model B and cron cadence (not daily).
  const flowBlueprint = buildHeuristicBlueprint('Mon & Fri sync flow', 'en', 'flow');
  flowBlueprint.flow!.optionalSchedule = {
    enabled: true,
    label: 'Mon & Fri',
    cron: '0 9 * * 1,5',
  };
  const committedFlow = domain.commitBlueprint({ blueprint: flowBlueprint, ...modelB });
  const savedBlueprintFlow = store.get<{ id: string; selection?: unknown }>('flows', committedFlow.id);
  assert.deepEqual(savedBlueprintFlow?.selection, { kind: 'direct', connectionId: 'conn-b', modelId: 'model-b' });
  assert.equal(savedSchedules[1]?.frequency, 'cron');
  assert.equal(savedSchedules[1]?.cronExpr, '0 9 * * 1,5');
  assert.deepEqual(savedSchedules[1]?.modelOverride, { kind: 'direct', connectionId: 'conn-b', modelId: 'model-b' });
});

test('first-turn failure recovery via retry and editAndResend preserves onboardingTextOnly isolation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-first-recover-'));
  const store = openWorkspace(join(dir, 'workspace.sqlite'));
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const requests: Parameters<Models['execute']>[0][] = [];
  let attemptCount = 0;
  const models: Models = {
    handlers: {},
    async execute(input) {
      requests.push(input);
      attemptCount += 1;
      if (attemptCount <= 2) throw new Error('MODEL_TEMPORARY_ERROR');
      return { text: 'Recovered reply.' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();
  t.after(async () => {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.put('model_connections', { id: 'src', version: 1, name: 'Test', kind: 'pi', enabled: true, identityEpoch: 1 });
  store.put('models', {
    id: 'src:chat-1',
    connectionId: 'src',
    modelId: 'chat-1',
    version: 1,
    name: 'Chat 1',
    identityEpoch: 1,
    available: true,
    configured: true,
  });
  const model = firstTaskModels(store)[0]!;
  const domain = createOnboardingDomain({
    store,
    models,
    probeColdStart: async () => ({
      candidates: [],
      detectedLocalReadyCount: 0,
      localImportCount: 0,
      localImportSources: [],
      probedAt: Date.now(),
    }),
    saveBot: (input) => domains.handlers['bots.save']!(input) as Data,
    saveFlow: (input) => domains.handlers['flows.save']!(input) as Data,
    sendMessage: (input) => domains.handlers['conversations.send']!(input) as Data,
  });

  const receipt = domain.handlers['onboarding.startTask']!({
    ...model,
    requestId: 'recover-1',
    prompt: 'Draft a short greeting',
    language: 'en',
  }) as FirstTaskReceipt;
  const failed1 = await runtime.runs.wait(receipt.runId);
  assert.equal(failed1.status, 'failed');

  // 1. Retry preserves onboardingTextOnly isolation.
  const retried = domains.handlers['conversations.retry']!({
    botId: receipt.botId,
    sessionId: receipt.sessionId,
    runId: receipt.runId,
    requestId: 'retry-1',
  }) as { runId: string };
  const failed2 = await runtime.runs.wait(retried.runId);
  assert.equal(failed2.status, 'failed');
  assert.deepEqual(requests[1]!.prepared.tools, []);
  assert.equal(requests[1]!.prepared.metadata?.onboardingTextOnly, true);

  // 2. Edit & resend also preserves onboardingTextOnly isolation and strips contextRefs.
  const userMessage = store
    .list<{ id: string; role: string; sessionId: string }>('messages')
    .find((m) => m.sessionId === receipt.sessionId && m.role === 'user')!;
  const edited = domains.handlers['conversations.editAndResend']!({
    botId: receipt.botId,
    sessionId: receipt.sessionId,
    messageId: userMessage.id,
    text: 'Draft a shorter greeting',
    contextRefs: [{ kind: 'file', path: 'secret.txt' }],
    requestId: 'edit-1',
  }) as { runId: string };
  const succeeded = await runtime.runs.wait(edited.runId);
  assert.equal(succeeded.status, 'succeeded', JSON.stringify(succeeded.error));
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2]!.prepared.tools, []);
  assert.equal(requests[2]!.prepared.metadata?.toolExecutionMode, 'host_controlled_strict');
  assert.equal(requests[2]!.prepared.metadata?.allowWebSearch, false);
  assert.equal(requests[2]!.prepared.metadata?.allowShell, false);
  assert.equal(requests[2]!.prepared.metadata?.onboardingTextOnly, true);
  assert.equal(requests[2]!.prepared.messages.length, 2);
  assert.deepEqual(requests[2]!.prepared.messages[1], { role: 'user', content: 'Draft a shorter greeting' });
});

test('firstTaskModels skips embedding models in favor of chat models', (t) => {
  const { store } = fixture(t);
  store.put('model_connections', {
    id: 'ollama',
    version: 1,
    name: 'Ollama',
    kind: 'pi',
    enabled: true,
    identityEpoch: 1,
  });
  store.put('models', {
    id: 'ollama:all-minilm',
    connectionId: 'ollama',
    modelId: 'all-minilm',
    version: 1,
    name: 'all-minilm',
    identityEpoch: 1,
    available: true,
    configured: true,
  });
  store.put('models', {
    id: 'ollama:llama3.2',
    connectionId: 'ollama',
    modelId: 'llama3.2',
    version: 1,
    name: 'Llama 3.2',
    identityEpoch: 1,
    available: true,
    configured: true,
  });
  const list = firstTaskModels(store);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.modelId, 'llama3.2');
});
