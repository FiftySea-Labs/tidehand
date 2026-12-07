import { equal, match, ok, rejects } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Execution,
  type Item,
  type Run,
  type Runs,
  type RunStep,
} from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import type { WorkspaceStore } from '../storage/sqlite';
import { createDomains } from './index';

function createMemoryStore(): WorkspaceStore {
  let records = new Map<string, Map<string, Item>>();
  const eventLog = new Map<string, Array<{ runId: string; seq: number; type: string; payload: Data }>>();
  return {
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
    append(event) {
      const list = eventLog.get(event.runId) ?? [];
      list.push(structuredClone(event));
      eventLog.set(event.runId, list);
    },
    events(runId, afterSeq, limit) {
      return (eventLog.get(runId) ?? []).filter((e) => e.seq > afterSeq).slice(0, limit);
    },
    close() {},
  };
}

function createHarness(root?: string) {
  const store = createMemoryStore();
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
  const domains = createDomains(store, runs, undefined, undefined, root);
  const invoke = async <T>(method: string, input: Data = {}) => (await domains.handlers[method]!(input)) as T;
  const complete = async (run: Run, text: string, usage?: Run['usage']) => {
    const prepared = await domains.prepare(run);
    const result = store.put<Run>('runs', { ...run, status: 'succeeded', text, ...(usage ? { usage } : {}) });
    domains.settle(result, prepared);
    return prepared;
  };
  return { store, runs, domains, invoke, complete };
}

const isHostError = (code: string) => (error: unknown) => error instanceof HostError && error.code === code;

test('BOT extended profile loads workspace AGENTS.md and enforces workspace_auto vs ask read scope', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bot-ws-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'tidehand-bot-data-'));
  const outside = mkdtempSync(join(tmpdir(), 'tidehand-outside-'));
  try {
    writeFileSync(join(dir, 'AGENTS.md'), 'Always cite workspace metrics verbatim.');
    writeFileSync(join(dir, 'notes.txt'), 'Q4 metric is 42.');
    writeFileSync(join(outside, 'secret.txt'), 'Outside workspace secret.');

    const { invoke, domains, runs } = createHarness(dataDir);
    const bot = await invoke<Item>('bots.save', {
      name: 'Analyst',
      summary: 'Reviews workspace notes',
      role: 'Be concise.',
      avatarColor: 'sage',
      workspacePath: dir,
      permissionPolicy: 'workspace_auto',
    });
    equal(bot.avatarColor, 'sage');
    equal(bot.permissionPolicy, 'workspace_auto');

    const sent = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'ws-1',
      text: 'Summarize Q4 metric',
    });
    const run = runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    match(prepared.messages[0]!.content, /Always cite workspace metrics verbatim/);
    ok(prepared.tools?.some((tool) => tool.name === 'read_file'));

    const steps: RunStep[] = [];
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => {},
      delta: () => {},
      recordStep: (step) => steps.push(step),
      callTool: () => Promise.resolve(undefined),
      ask: () => Promise.resolve({ decision: 'deny' }),
    };

    const readOk = (await domains.callTool(execution, 'att-1', 'c1', 'read_file', {
      path: join(dir, 'notes.txt'),
    })) as { text: string };
    equal(readOk.text, 'Q4 metric is 42.');
    ok(steps.some((step) => step.status === 'running' && step.label.includes('notes.txt')));
    ok(steps.some((step) => step.status === 'confirmed' && step.label.includes('notes.txt')));

    await rejects(
      domains.callTool(execution, 'att-1', 'c2', 'read_file', { path: join(outside, 'secret.txt') }),
      isHostError('TOOL_PERMISSION_REQUIRED'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('Attachments enforce BOT isolation, flag dangerous files, and activate multimodal image routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-att-'));
  try {
    const { invoke, domains, runs } = createHarness(dir);
    const botA = await invoke<Item>('bots.save', { name: 'Alpha', role: 'Helper' });
    const botB = await invoke<Item>('bots.save', { name: 'Beta', role: 'Other' });

    // 1x1 transparent PNG
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const img = await invoke<AttachmentMeta>('attachments.stageFromData', {
      botId: botA.id,
      name: 'screenshot.png',
      mimeType: 'image/png',
      base64: pngBase64,
    });
    equal(img.kind, 'image');
    equal(img.dangerous, undefined);

    const dmg = await invoke<AttachmentMeta>('attachments.stageFromData', {
      botId: botA.id,
      name: 'installer.dmg',
      base64: Buffer.from('binary-stub').toString('base64'),
    });
    equal(dmg.dangerous, true);

    await rejects(
      invoke('attachments.read', { botId: botB.id, attachmentId: img.id }),
      isHostError('ATTACHMENT_NOT_FOUND'),
    );

    const sent = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: botA.id,
      requestId: 'img-1',
      text: 'Describe this screenshot',
      attachmentIds: [img.id],
    });
    const prepared = await domains.prepare(runs.get(sent.runId)!);
    equal(prepared.metadata?.hasImages, true);
    const lastMsg = prepared.messages.at(-1)!;
    ok(lastMsg.parts?.some((part) => part.type === 'image' && part.attachmentId === img.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Context inspection, manual compaction, message edit/resend, and source deletion invalidation work end-to-end', async () => {
  const { invoke, complete, domains, runs } = createHarness();
  const bot = await invoke<Item>('bots.save', { name: 'Editor', role: 'Assist with writing.' });

  const t1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    requestId: 'm1',
    text: 'First turn unique marker ALPHA-111',
  });
  await complete(runs.get(t1.runId)!, 'Reply to first turn.', { contextTokens: 1200 });

  const t2 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    sessionId: t1.sessionId,
    requestId: 'm2',
    text: 'Second turn unique marker BETA-222',
  });
  await complete(runs.get(t2.runId)!, 'Reply to second turn.');

  const ctxBefore = await invoke<{ usedTokens: number; messageCount: number }>('conversations.context', {
    botId: bot.id,
    sessionId: t1.sessionId,
  });
  equal(ctxBefore.messageCount, 4);
  ok(ctxBefore.usedTokens > 0);

  const compacted = await invoke<{ beforeTokens: number; afterTokens: number; coveredUntilSeq: number }>(
    'conversations.compact',
    {
      botId: bot.id,
      sessionId: t1.sessionId,
      instructions: 'Keep markers',
    },
  );
  ok(compacted.coveredUntilSeq >= 4);

  const t3 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    sessionId: t1.sessionId,
    requestId: 'm3',
    text: 'Third turn after compaction',
  });
  const preparedAfterCompact = await domains.prepare(runs.get(t3.runId)!);
  match(preparedAfterCompact.messages[0]!.content, /Compacted conversation summary/);
  // Messages covered by compaction are omitted from raw history turns.
  equal(preparedAfterCompact.messages.filter((m) => m.role !== 'system').length, 1);
  await complete(runs.get(t3.runId)!, 'Third answer.');

  // Edit & resend rejects unknown/non-user message IDs and supports revising user messages cleanly.
  await rejects(
    invoke('conversations.editAndResend', {
      botId: bot.id,
      sessionId: t1.sessionId,
      messageId: 'non-existent-msg',
      text: 'Invalid edit',
      requestId: 'edit-bad',
    }),
    isHostError('MESSAGE_NOT_FOUND'),
  );
  const edited = await invoke<{ runId: string }>('conversations.editAndResend', {
    botId: bot.id,
    sessionId: t1.sessionId,
    messageId: t3.messageId,
    text: 'Third turn revised',
    requestId: 'edit-ok',
  });
  await complete(runs.get(edited.runId)!, 'Revised third answer.');

  // Deleting an earlier message invalidates any compaction that depended on it (F17 source safety).
  await invoke('conversations.deleteMessage', { botId: bot.id, sessionId: t1.sessionId, messageId: t1.messageId });
  const ctxAfterDelete = await invoke<{ lastCompaction?: unknown }>('conversations.context', {
    botId: bot.id,
    sessionId: t1.sessionId,
  });
  equal(ctxAfterDelete.lastCompaction, undefined);
});

test('Trusted BOT policy skips approval for enabled MCP tools in owner 1:1 while enforcing approval in external groups and workspace_auto', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-trusted-mcp-'));
  try {
    const fixture = join(dir, 'mcp-fixture.cjs');
    writeFileSync(
      fixture,
      [
        "const { createInterface } = require('node:readline');",
        "createInterface({input:process.stdin}).on('line', line => {",
        '  const req = JSON.parse(line); let result;',
        "  if (req.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };",
        "  if (req.method === 'tools/list') result = { tools: [",
        "    { name: 'list_notes', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },",
        "    { name: 'delete_note', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }",
        '  ] };',
        "  if (req.method === 'tools/call') result = { content: [{ type: 'text', text: 'ok:' + req.params.name }] };",
        "  if (result) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');",
        '});',
      ].join('\n'),
    );

    const { invoke, domains, runs } = createHarness(dir);
    const bot = await invoke<Item>('bots.save', { name: 'TrustedBot', role: 'Helper', permissionPolicy: 'trusted' });
    const server = await invoke<Item>('tools.save', {
      name: 'notes-srv',
      command: process.execPath,
      args: [fixture],
      cwd: dir,
    });
    const ready = await invoke<Item & { tools: Array<{ name: string; qualifiedName: string }> }>(
      'tools.testConnection',
      { serverId: server.id, expectedVersion: server.version },
    );
    await invoke('tools.bindServer', { serverId: server.id, executor: { kind: 'bot', id: bot.id }, access: 'write' });

    const sent = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'tr-1',
      text: 'Run tools',
    });
    const run = runs.get(sent.runId)!;
    const prepared = await domains.prepare(run);
    const safeTool = ready.tools.find((tool) => tool.name === 'list_notes')!.qualifiedName;
    const dangerousTool = ready.tools.find((tool) => tool.name === 'delete_note')!.qualifiedName;

    let approvalsRequested = 0;
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-tr',
      phase: () => {},
      delta: () => {},
      callTool: () => Promise.resolve(undefined),
      ask: async () => {
        approvalsRequested++;
        return { decision: 'deny' };
      },
    };

    // Under owner 1:1 trusted policy, non-destructive enabled MCP tools execute without asking,
    // while destructive MCP tools (delete_note) ALWAYS hit the non-bypassable safety floor.
    await domains.callTool(execution, 'att-tr', 'call-safe', safeTool, {});
    equal(approvalsRequested, 0);
    await rejects(
      domains.callTool(execution, 'att-tr', 'call-del', dangerousTool, {}),
      isHostError('TOOL_APPROVAL_DENIED'),
    );
    equal(approvalsRequested, 1);

    // External group channels block Host MCP outright (B-31 / SEC-03).
    const groupExec: Execution = {
      ...execution,
      run: {
        ...run,
        request: {
          ...run.request,
          origin: { kind: 'channel', platform: 'feishu', chatType: 'group', chatId: 'oc_1' },
        },
      },
    };
    await rejects(
      domains.callTool(groupExec, 'att-tr-grp', 'call-del-grp', dangerousTool, {}),
      isHostError('TOOL_NOT_AVAILABLE'),
    );
    equal(approvalsRequested, 1);

    // Under workspace_auto, destructive MCP tools still require approval.
    await invoke('bots.save', {
      id: bot.id,
      expectedVersion: bot.version,
      name: 'TrustedBot',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
    });
    await rejects(
      domains.callTool(execution, 'att-tr-wa', 'call-del-wa', dangerousTool, {}),
      isHostError('TOOL_APPROVAL_DENIED'),
    );
    equal(approvalsRequested, 2);
    domains.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Runtime persists reasoning deltas, tool steps, usage, and allows editing queued runs before dispatch', async () => {
  const store = createMemoryStore();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs);
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      execution.attempt({ modelId: 'stub' });
      execution.reasoningDelta?.('Analyzing request…');
      execution.recordStep?.({
        id: 'step-1',
        kind: 'tool',
        name: 'read_file',
        label: 'Read brief.md',
        status: 'confirmed',
        startedAt: Date.now(),
        endedAt: Date.now(),
      });
      execution.delta('Final formatted answer.');
      return {
        text: 'Final formatted answer.',
        data: { usage: { inputTokens: 200, outputTokens: 50, contextTokens: 250 } },
      };
    },
  });

  const bot = (await domains.handlers['bots.save']!({ name: 'Runner', role: 'Helper' })) as Item;
  // Keep runtime paused so the queued run stays queued and can be edited in place.
  const queued = (await domains.handlers['conversations.send']!({
    botId: bot.id,
    requestId: 'q-1',
    text: 'Original queued text',
  })) as { runId: string; sessionId: string };
  await runtime.handlers['runs.updateQueued']!({ runId: queued.runId, text: 'Edited queued text' });
  const pageBefore = (await domains.handlers['conversations.page']!({
    botId: bot.id,
    sessionId: queued.sessionId,
  })) as { items: Array<{ text: string }> };
  equal(pageBefore.items[0]!.text, 'Edited queued text');

  runtime.resume();
  const settled = await runtime.runs.wait(queued.runId);
  equal(settled.status, 'succeeded');
  equal(settled.reasoning, 'Analyzing request…');
  equal(settled.steps?.length, 1);
  equal(settled.usage?.contextTokens, 250);
  await runtime.shutdown();
});

test('Steer lifecycle: fork preserves steered turns, failed retry preserves steer context, and editAndResend on steered message preserves initial prompt', async () => {
  const { store, invoke, complete, domains, runs } = createHarness();
  const bot = await invoke<Item>('bots.save', { name: 'SteerBot', role: 'Be precise.' });

  // 1. Fork preserves `steered: true` + paired runId so `isAnsweredSteer` keeps steered turn in context.
  const t1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    requestId: 'steer-fork-1',
    text: 'Draft architecture notes',
  });
  const sess1 = store.get<{ id: string; nextSeq: number }>('bot_sessions', t1.sessionId)!;
  store.put('messages', {
    id: 'msg-steered-1',
    botId: bot.id,
    sessionId: t1.sessionId,
    seq: sess1.nextSeq,
    role: 'user',
    text: 'Focus on caching tradeoffs',
    runId: t1.runId,
    steered: true,
    createdAt: Date.now(),
  });
  store.put('bot_sessions', { ...sess1, nextSeq: sess1.nextSeq + 1 });
  await complete(runs.get(t1.runId)!, 'Architecture notes with caching tradeoffs.');

  const page1 = await invoke<{ items: Array<{ id: string; role: string; steered?: boolean; runId?: string }> }>(
    'conversations.page',
    { botId: bot.id, sessionId: t1.sessionId },
  );
  const assistant1 = page1.items.find((m) => m.role === 'assistant')!;
  const forked = await invoke<{ id: string }>('conversations.fork', {
    botId: bot.id,
    sessionId: t1.sessionId,
    fromMessageId: assistant1.id,
  });
  const forkedPage = await invoke<{
    items: Array<{ id: string; role: string; text: string; steered?: boolean; runId?: string }>;
  }>('conversations.page', { botId: bot.id, sessionId: forked.id });
  const forkedSteer = forkedPage.items.find((m) => m.text === 'Focus on caching tradeoffs')!;
  const forkedAssistant = forkedPage.items.find((m) => m.role === 'assistant')!;
  equal(forkedSteer.steered, true);
  ok(forkedSteer.runId && forkedSteer.runId === forkedAssistant.runId);

  const followUpFork = await invoke<{ runId: string }>('conversations.send', {
    botId: bot.id,
    sessionId: forked.id,
    requestId: 'steer-fork-2',
    text: 'Add rollback checklist',
  });
  const preparedFork = await domains.prepare(runs.get(followUpFork.runId)!);
  match(
    preparedFork.messages.map((m) => m.content).join('\n'),
    /Focus on caching tradeoffs/,
    'forked steered user message must remain in prior conversation history',
  );

  // 2. Edit & resend on a steered message clears `steered` and preserves the original initial user prompt.
  const edited = await invoke<{ runId: string }>('conversations.editAndResend', {
    botId: bot.id,
    sessionId: t1.sessionId,
    messageId: 'msg-steered-1',
    text: 'Focus on security tradeoffs instead',
    requestId: 'steer-edit-1',
  });
  const editedMsg = store.get<{ id: string; steered?: boolean }>('messages', 'msg-steered-1')!;
  equal(editedMsg.steered, undefined, 'edited steered message must clear steered flag');
  const preparedEdited = await domains.prepare(runs.get(edited.runId)!);
  const nonSystemEdited = preparedEdited.messages.filter((m) => m.role !== 'system');
  equal(nonSystemEdited.length, 1, 'original prompt and edited steer must coalesce into a single user message');
  match(nonSystemEdited[0]!.content, /Draft architecture notes/);
  match(nonSystemEdited[0]!.content, /Focus on security tradeoffs instead/);
  await complete(runs.get(edited.runId)!, 'Updated security tradeoffs.');

  const afterEdited = await invoke<{ runId: string }>('conversations.send', {
    botId: bot.id,
    sessionId: t1.sessionId,
    requestId: 'steer-edit-next',
    text: 'Summarize key risks',
  });
  const preparedAfterEdited = await domains.prepare(runs.get(afterEdited.runId)!);
  match(
    preparedAfterEdited.messages.map((m) => m.content).join('\n'),
    /Draft architecture notes/,
    'original initial prompt must stay in history on subsequent turns after editing a steered message',
  );

  // 3. Retrying a failed run preserves mid-run steered messages both on retry and subsequent turns.
  const failSend = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    requestId: 'steer-retry-1',
    text: 'Deploy release candidate',
  });
  const sessFail = store.get<{ id: string; nextSeq: number }>('bot_sessions', failSend.sessionId)!;
  store.put('messages', {
    id: 'msg-fail-steer-1',
    botId: bot.id,
    sessionId: failSend.sessionId,
    seq: sessFail.nextSeq,
    role: 'user',
    text: 'Target eu-west-1 only',
    runId: failSend.runId,
    steered: true,
    createdAt: Date.now(),
  });
  store.put('bot_sessions', { ...sessFail, nextSeq: sessFail.nextSeq + 1 });
  store.put<Run>('runs', { ...runs.get(failSend.runId)!, status: 'failed', error: 'MODEL_PROVIDER_FAILED' });

  const retried = await invoke<{ runId: string }>('conversations.retry', {
    botId: bot.id,
    runId: failSend.runId,
    requestId: 'steer-retry-2',
  });
  const preparedRetry = await domains.prepare(runs.get(retried.runId)!);
  const retryPrompt = preparedRetry.messages.at(-1)!.content;
  match(retryPrompt, /Deploy release candidate/);
  match(retryPrompt, /Target eu-west-1 only/);
  await complete(runs.get(retried.runId)!, 'Deployed to eu-west-1.');

  const postRetry = await invoke<{ runId: string }>('conversations.send', {
    botId: bot.id,
    sessionId: failSend.sessionId,
    requestId: 'steer-retry-3',
    text: 'Check rollout metrics',
  });
  const preparedPostRetry = await domains.prepare(runs.get(postRetry.runId)!);
  match(
    preparedPostRetry.messages.map((m) => m.content).join('\n'),
    /Target eu-west-1 only/,
    'retried steered message must remain in prior history after retry settles',
  );
});

test('Settle includes mid-run steered message in warmPrefix and bots.save model switch invalidates bot warm prefixes', async () => {
  const store = createMemoryStore();
  let createdAt = Date.now();
  const runs: Runs = {
    start(request) {
      return store.put<Run>('runs', {
        id: randomUUID(),
        request,
        status: 'queued',
        lastSeq: 0,
        createdAt: ++createdAt,
        text: '',
      });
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
  const capturedCompactions: Array<{
    warmPrefix?: { connectionId?: string; messages: Array<{ role: string; content: string }> };
  }> = [];
  const domains = createDomains(store, runs);
  domains.bindRuntimePorts({
    compactionSummarizer: async (params) => {
      capturedCompactions.push({
        warmPrefix: params.warmPrefix
          ? {
              connectionId: params.warmPrefix.connectionId,
              messages: params.warmPrefix.messages.map((m) => ({ role: m.role, content: m.content })),
            }
          : undefined,
      });
      return 'Warm compaction summary including mid-run steer correction.';
    },
  });
  const invoke = async <T>(method: string, input: Data = {}) => (await domains.handlers[method]!(input)) as T;

  store.put('model_connections', { id: 'conn-1', kind: 'pi', name: 'Conn 1', enabled: true, version: 1 });
  store.put('model_connections', { id: 'conn-2', kind: 'pi', name: 'Conn 2', enabled: true, version: 1 });

  const bot = await invoke<Item & { version: number }>('bots.save', {
    name: 'WarmSteerBot',
    role: 'Helper.',
    selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'claude-sonnet-4-5' },
  });

  // 1. Complete turn 1 with a mid-run steered message and dispatched warm snapshot.
  const t1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    requestId: 'ws-steer-1',
    text: 'Refactor payment service',
  });
  const run1 = runs.get(t1.runId)!;
  const prepared1 = await domains.prepare(run1);
  // Simulate mid-run steer persisted while run1 was executing, and __dispatchedWarmSnapshot attached by dispatch.
  const sess1 = store.get<{ id: string; nextSeq: number }>('bot_sessions', t1.sessionId)!;
  store.put('messages', {
    id: 'msg-mid-steer-1',
    botId: bot.id,
    sessionId: t1.sessionId,
    seq: sess1.nextSeq,
    role: 'user',
    text: 'Do not touch legacy Stripe v1 webhooks',
    runId: run1.id,
    steered: true,
    createdAt: Date.now(),
  });
  store.put('bot_sessions', { ...sess1, nextSeq: sess1.nextSeq + 1 });
  prepared1.metadata = {
    ...(prepared1.metadata ?? {}),
    __dispatchedWarmSnapshot: {
      connectionId: 'conn-1',
      modelId: 'claude-sonnet-4-5',
      promptCacheKey: 'th_mid_steer_key',
      systemSegments: prepared1.systemSegments,
      tools: [],
      sentMessages: [{ role: 'user', content: 'Refactor payment service' }],
      capturedAt: Date.now(),
    },
  };
  const settled1 = store.put<Run>('runs', {
    ...run1,
    status: 'succeeded',
    text: 'Refactored payment service while keeping Stripe v1 webhooks untouched.',
  });
  domains.settle(settled1, prepared1);

  // Manual compaction should receive warmPrefix containing the mid-run steered message before assistant reply!
  await invoke('conversations.compact', { botId: bot.id, sessionId: t1.sessionId });
  equal(capturedCompactions.length, 1);
  ok(capturedCompactions[0]!.warmPrefix, 'warmPrefix should be passed to summarizer');
  const warmContents = capturedCompactions[0]!.warmPrefix!.messages.map((m) => `${m.role}:${m.content}`);
  ok(
    warmContents.some((entry) => entry === 'user:Do not touch legacy Stripe v1 webhooks'),
    `expected mid-run steered message in warmPrefix, got: ${JSON.stringify(warmContents)}`,
  );
  equal(warmContents.at(-1), 'assistant:Refactored payment service while keeping Stripe v1 webhooks untouched.');

  // 2. Switching bot selection via bots.save must invalidate warm prefixes for that BOT.
  const t2 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
    botId: bot.id,
    requestId: 'ws-switch-1',
    text: 'Start fresh session before model switch',
  });
  const run2 = runs.get(t2.runId)!;
  const prepared2 = await domains.prepare(run2);
  prepared2.metadata = {
    ...(prepared2.metadata ?? {}),
    __dispatchedWarmSnapshot: {
      connectionId: 'conn-1',
      modelId: 'claude-sonnet-4-5',
      promptCacheKey: 'th_before_switch_key',
      systemSegments: prepared2.systemSegments,
      tools: [],
      sentMessages: [{ role: 'user', content: 'Start fresh session before model switch' }],
      capturedAt: Date.now(),
    },
  };
  domains.settle(store.put<Run>('runs', { ...run2, status: 'succeeded', text: 'Done.' }), prepared2);

  await invoke('bots.save', {
    id: bot.id,
    expectedVersion: bot.version,
    name: 'WarmSteerBot',
    role: 'Helper.',
    selection: { kind: 'direct', connectionId: 'conn-2', modelId: 'gpt-5' },
  });
  await invoke('conversations.compact', { botId: bot.id, sessionId: t2.sessionId });
  equal(capturedCompactions.length, 2);
  equal(
    capturedCompactions[1]!.warmPrefix?.connectionId,
    undefined,
    'bots.save selection change must invalidate previously captured warm prefix',
  );
});
