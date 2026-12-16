import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createDomains } from './index';

function workspace() {
  let records = new Map<string, Map<string, Item>>();
  const store: Store = {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
  };
  let createdAt = Date.now();
  const runs: Runs = {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'queued',
          lastSeq: 0,
          createdAt: ++createdAt,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      return store.put<Run>('runs', { ...store.get<Run>('runs', id)!, status: 'cancelled' });
    },
  };
  const domains = createDomains(store, runs);
  const invoke = async <T>(method: string, input: Data = {}) => (await domains.handlers[method]!(input)) as T;
  const complete = async (run: Run, text: string) => {
    const prepared = await domains.prepare(run);
    const result = store.put<Run>('runs', { ...run, status: 'succeeded', text });
    domains.settle(result, prepared);
    return prepared;
  };
  return { store, runs, domains, invoke, complete };
}

type Submitted = { runId: string; sessionId: string; messageId: string };
type Bot = { id: string; version: number };
const isHostError = (code: string) => (error: unknown) => error instanceof HostError && error.code === code;

test('BOT turns follow conversation order and memory cannot cross BOTs', async () => {
  const ctx = workspace();
  const { invoke, complete, domains, runs } = ctx;
  const bot = await invoke<Bot>('bots.save', { name: 'First', role: 'First instructions' });
  const other = await invoke<Bot>('bots.save', { name: 'Second', role: 'Second instructions' });
  const firstInput = { botId: bot.id, requestId: 'one', text: 'First message' };
  const first = await invoke<Submitted>('conversations.send', firstInput);
  deepEqual(await invoke<Submitted>('conversations.send', firstInput), first);
  const second = await invoke<Submitted>('conversations.send', {
    botId: bot.id,
    sessionId: first.sessionId,
    requestId: 'two',
    text: 'Second message',
  });
  const prompt = await complete(runs.get(first.runId)!, 'First answer');
  ok(!prompt.messages.some((message) => message.content === 'Second message'));
  const next = await domains.prepare(runs.get(second.runId)!);
  deepEqual(
    next.messages.slice(1).map((message) => message.content),
    ['First message', 'First answer', 'Second message'],
  );
  const memory = await invoke<Item>('memory.save', { botId: bot.id, text: 'Isolated preference' });
  const withMemory = await domains.prepare(runs.get(second.runId)!);
  // Frozen system prompt stays prefix-cache stable while mid-session memory changes arrive via <turn-context>.
  equal(withMemory.messages[0]!.content, next.messages[0]!.content);
  match(withMemory.messages.at(-1)!.content, /Isolated preference/);
  ok(!String(withMemory.metadata?.handoffSystem).includes('Isolated preference'));
  const foreign = await invoke<Submitted>('conversations.send', {
    botId: other.id,
    requestId: 'other',
    text: 'Other message',
  });
  const withoutMemory = await domains.prepare(runs.get(foreign.runId)!);
  ok(!withoutMemory.messages.some((message) => message.content.includes('Isolated preference')));
  await rejects(
    invoke('conversations.page', { botId: other.id, sessionId: first.sessionId }),
    isHostError('CONVERSATION_NOT_FOUND'),
  );
  await invoke('memory.setEnabled', { botId: bot.id, id: memory.id, expectedVersion: memory.version, enabled: false });
  const withoutCurrentMemory = await domains.prepare(runs.get(second.runId)!);
  ok(!withoutCurrentMemory.messages.some((message) => message.content.includes('Isolated preference')));
  // Memory changes advance memoryEpoch for <turn-context> delta sync without invalidating the cached session handle.
  equal(withoutCurrentMemory.contextFingerprint, withMemory.contextFingerprint);
  ok(withoutCurrentMemory.metadata?.memoryEpoch !== withMemory.metadata?.memoryEpoch);
  const scheduled = runs.start({
    requestId: 'schedule-1',
    trigger: 'schedule',
    executor: { kind: 'bot', id: bot.id },
    target: { sessionId: first.sessionId },
    input: { instruction: 'Do this check', historyScope: 'none' },
    origin: { scheduleId: 'schedule-1' },
  });
  const schedulePrompt = await domains.prepare(scheduled);
  equal(schedulePrompt.sessionMode, 'new_ephemeral');
  equal(schedulePrompt.messages.length, 2);
});

test('Task uses explicit inputs for each independent run and preserves the executed definition version', async () => {
  const { invoke, complete, domains, runs } = workspace();
  const definition = {
    name: 'Report',
    goal: 'Write a brief',
    steps: ['Summarize the input'],
    output: 'Text',
    inputFields: [{ name: 'title', type: 'text', required: true }],
  };
  const task = await invoke<Item>('flows.save', definition);
  await rejects(
    invoke('flows.start', { flowId: task.id, requestId: 'invalid', input: {} }),
    isHostError('FLOW_INPUT_REQUIRED'),
  );
  const a = await invoke<{ runId: string }>('flows.start', {
    flowId: task.id,
    requestId: 'a',
    input: { title: 'marker-a' },
  });
  await complete(runs.get(a.runId)!, 'result-a');
  await invoke('flows.save', {
    ...definition,
    id: task.id,
    expectedVersion: task.version,
    goal: 'Write a full report',
  });
  const b = await invoke<{ runId: string }>('flows.start', {
    flowId: task.id,
    requestId: 'b',
    input: { title: 'marker-b' },
  });
  const next = await domains.prepare(runs.get(b.runId)!);
  equal(next.sessionMode, 'new_ephemeral');
  equal(next.metadata?.definitionVersion, 2);
  equal(runs.get(a.runId)?.result?.definitionVersion, 1);
  match(next.messages[1]!.content, /marker-b/);
  ok(!next.messages.some((message) => message.content.includes('marker-a') || message.content.includes('result-a')));
  ok(a.runId !== b.runId);
});

test('stdio MCP rechecks authorization and deduplicates concurrent approved effects', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tidehand-mcp-domain-'));
  const ctx = workspace();
  try {
    const fixture = join(directory, 'fixture.cjs');
    const effects = join(directory, 'effects.txt');
    writeFileSync(
      fixture,
      [
        "const { createInterface } = require('node:readline');",
        "const { appendFileSync } = require('node:fs');",
        "createInterface({input:process.stdin}).on('line',value=>{",
        'const req=JSON.parse(value); let result;',
        "if(req.method==='initialize') result={protocolVersion:'2025-11-25',capabilities:{tools:{}}};",
        "if(req.method==='tools/list') result={tools:[{name:'write_fixture',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}}]};",
        "if(req.method==='tools/call') {appendFileSync(process.argv[2],req.params.arguments.value+'\\n'); result={content:[{type:'text',text:'Written'}]};}",
        "if(result) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n');",
        '});',
      ].join('\n'),
    );
    const { invoke, domains, runs } = ctx;
    const bot = await invoke<Bot>('bots.save', { name: 'MCP user', role: 'Use only allowed tools' });
    const server = await invoke<Item>('tools.save', {
      name: 'Fixture',
      command: process.execPath,
      args: [fixture, effects],
      cwd: directory,
    });
    const ready = await invoke<Item & { tools: Array<{ qualifiedName: string }> }>('tools.testConnection', {
      serverId: server.id,
      expectedVersion: server.version,
    });
    const toolName = ready.tools[0]!.qualifiedName;
    const grant = await invoke<Item>('grants.save', {
      executor: { kind: 'bot', id: bot.id },
      toolName,
      access: 'write',
    });
    const sent = await invoke<Submitted>('conversations.send', {
      botId: bot.id,
      requestId: 'tool-turn',
      text: 'Use the authorized fixture',
    });
    const run = runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    let approvals = 0;
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt',
      phase() {},
      delta() {},
      callTool: async () => undefined,
      async ask() {
        approvals++;
        return { decision: 'allow' };
      },
    };
    const first = domains.callTool(execution, 'attempt-1', 'call-1', toolName, { value: 'one' });
    const duplicate = domains.callTool(execution, 'attempt-1', 'call-1', toolName, { value: 'one' });
    deepEqual(await Promise.all([first, duplicate]), [
      { content: [{ type: 'text', text: 'Written' }] },
      { content: [{ type: 'text', text: 'Written' }] },
    ]);
    equal(approvals, 1);
    equal(readFileSync(effects, 'utf8'), 'one\n');
    await rejects(
      domains.callTool(execution, 'attempt-1', 'call-1', toolName, { value: 'altered' }),
      isHostError('TOOL_REQUEST_CONFLICT'),
    );
    execution.ask = async () => {
      await invoke('grants.revoke', { id: grant.id, expectedVersion: grant.version });
      return { decision: 'allow' };
    };
    await rejects(
      domains.callTool(execution, 'attempt-1', 'call-2', toolName, { value: 'two' }),
      isHostError('TOOL_GRANT_CHANGED'),
    );
    equal(readFileSync(effects, 'utf8'), 'one\n');
  } finally {
    ctx.domains.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test('memory review advances only on success and publishes a candidate before application', async () => {
  const { invoke, complete, domains, runs, store } = workspace();
  const bot = await invoke<Bot>('bots.save', { name: 'Keeper', role: 'Keep explicit preferences' });
  let sessionId: string | undefined;
  let messageId: string | undefined;
  for (let index = 0; index < 3; index++) {
    const turn = await invoke<Submitted>('conversations.send', {
      botId: bot.id,
      sessionId,
      requestId: String(index),
      text: 'I prefer concise notes',
    });
    sessionId = turn.sessionId;
    messageId = turn.messageId;
    await complete(runs.get(turn.runId)!, 'Confirmed');
  }
  await invoke('memory.saveReviewSettings', {
    botId: bot.id,
    enabled: true,
    writeMode: 'suggest_only',
    timezone: 'UTC',
    hour: 0,
    minute: 0,
    sessionIds: [sessionId],
  });
  domains.tick?.(Date.now());
  const run = store.list<Run>('runs').find((row) => row.request.trigger === 'memory_review')!;
  const prepared = await domains.prepare(run);
  const execution: Execution = {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => 'review-attempt',
    phase() {},
    delta() {},
    ask: async () => ({}),
    callTool: async () => undefined,
  };
  await domains.callTool(execution, 'review-attempt', 'candidate', 'review_propose_memory', {
    text: 'Concise notes',
    sourceRefs: [messageId],
  });
  equal((await invoke<Item[]>('memory.candidates', { botId: bot.id })).length, 0);
  domains.settle(store.put<Run>('runs', { ...run, status: 'succeeded' }), prepared);
  const [candidate] = await invoke<Item[]>('memory.candidates', { botId: bot.id });
  ok(candidate);
  equal((await invoke<Item[]>('memory.list', { botId: bot.id })).length, 0);
  await invoke('memory.applyCandidate', {
    botId: bot.id,
    candidateId: candidate.id,
    expectedVersion: candidate.version,
  });
  equal((await invoke<Item[]>('memory.list', { botId: bot.id })).length, 1);
  ok(store.list('memory_review_cursors').length > 0);
});

test('follow-up disable between preparation and completion prevents conversation publication', async () => {
  const { invoke, domains, runs, store } = workspace();
  const bot = await invoke<Bot>('bots.save', { name: 'Follow-up', role: 'Follow up when asked' });
  const session = await invoke<Item>('conversations.create', { botId: bot.id });
  const config = await invoke<Item>('followUps.setEnabled', { botId: bot.id, enabled: true });
  await invoke('followUps.save', { botId: bot.id, sessionId: session.id, title: 'Check status', dueAt: 1 });
  domains.tick?.(Date.now());
  const run = store.list<Run>('runs').find((item) => item.request.trigger === 'follow_up')!;
  const prepared = await domains.prepare(run);
  await invoke('followUps.setEnabled', { botId: bot.id, enabled: false, expectedVersion: config.version });
  domains.settle(store.put<Run>('runs', { ...run, status: 'succeeded', text: 'Suppress this reply' }), prepared);
  equal(runs.get(run.id)?.text, '');
  equal(
    (await invoke<{ items: Item[] }>('conversations.page', { botId: bot.id, sessionId: session.id })).items.length,
    0,
  );
});

test('Task Skill bindings are versioned and a declared tool step requires its matching receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tidehand-domain-skill-'));
  const { invoke, domains, runs } = workspace();
  try {
    const manifest = join(directory, 'SKILL.md');
    const resource = join(directory, 'resource.txt');
    writeFileSync(manifest, 'name: scoped fixture\nUse the accepted input.');
    writeFileSync(resource, 'only current owned resource');
    const task = await invoke<Item>('flows.save', {
      name: 'Read resource',
      goal: 'Read authorized input',
      output: 'Text',
      steps: [{ id: 'inspect', instruction: 'Read the authorized test file', kind: 'tool', toolName: 'read_file' }],
    });
    const skill = await invoke<Item>('skills.add', { path: manifest });
    await invoke('skills.bind', { skillId: skill.id, executor: { kind: 'flow', id: task.id }, required: true });
    const updated = await invoke<Item>('flows.get', { flowId: task.id });
    equal(updated.version, 2);
    const old = await invoke<Item>('flows.version', { flowId: task.id, version: 1 });
    equal(old.skillRefs, undefined);
    const { runId } = await invoke<{ runId: string }>('flows.start', { flowId: task.id, requestId: 'test-tool' });
    const run = runs.get(runId)!;
    await rejects(
      Promise.resolve().then(() => domains.prepare(run)),
      isHostError('FLOW_REQUIRED_TOOL_UNAVAILABLE'),
    );
    const grant = await invoke<Item>('grants.save', {
      executor: { kind: 'flow', id: task.id },
      toolName: 'read_file',
      resourcePath: directory,
      access: 'read',
    });
    const prepared = await domains.prepare(run);
    match(prepared.messages[0]!.content, /invoke_flow_tool stepId=inspect/);
    ok(prepared.messages.some((message) => message.content.includes('Use the accepted input.')));
    deepEqual(prepared.metadata?.stepOutcome, { status: 'failed', error: 'FLOW_REQUIRED_STEP_NOT_RUN' });
    domains.validatePrepared(run, prepared);
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt',
      phase() {},
      delta() {},
      ask: async () => ({}),
      callTool: async () => undefined,
    };
    const data = await domains.callTool(execution, 'attempt', 'call', 'invoke_flow_tool', {
      stepId: 'inspect',
      toolName: 'read_file',
      arguments: { path: resource },
    });
    deepEqual(data, { text: 'only current owned resource' });
    equal(prepared.metadata?.stepOutcome, undefined);
    await invoke('grants.revoke', { id: grant.id, expectedVersion: grant.version });
    await rejects(
      Promise.resolve().then(() => domains.validatePrepared(run, prepared)),
      isHostError('TOOL_GRANT_CHANGED'),
    );
    await invoke('skills.unbind', { skillId: skill.id, executor: { kind: 'flow', id: task.id } });
    equal((await invoke<Item>('flows.get', { flowId: task.id })).version, 3);
  } finally {
    domains.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
