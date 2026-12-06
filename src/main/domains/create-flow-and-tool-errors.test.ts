import { equal, match, ok, rejects } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type Run,
  type RunRequest,
  type RunStep,
  type Runs,
  type Store,
  type ToolDefinition,
} from '../../shared/host';
import { formatToolErrorPayload, formatToolErrorText, formatToolStepErrorDetail } from '../../shared/tool-errors';
import { createControlledToolBridge } from '../models/acp-bridge';
import { createCodex } from '../models/codex';
import { piProxy } from '../models/pi-proxy';
import { ChildProcesses } from '../models/process';
import type { Connection, RuntimeInput } from '../models/types';
import { createDomains } from './index';
import { validateToolArguments } from './mcp-schema';
import { botCallTools, FLOW_DEFINITION_SCHEMA, flowCallTool } from './object-calls';

function memoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let bucket = tables.get(name);
    if (!bucket) {
      bucket = new Map();
      tables.set(name, bucket);
    }
    return bucket;
  };
  return {
    get<T extends Item = Item>(name: string, key: string) {
      const value = table(name).get(key);
      return value ? (structuredClone(value) as T) : undefined;
    },
    list<T extends Item = Item>(name: string) {
      return [...table(name).values()].map((item) => structuredClone(item) as T);
    },
    put<T extends Item>(name: string, item: T) {
      table(name).set(item.id, structuredClone(item));
      return structuredClone(item);
    },
    remove(name: string, key: string) {
      table(name).delete(key);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

function fakeRuns(store: Store): Runs {
  let seq = 0;
  return {
    start(request: RunRequest) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      if (existing) return existing;
      const run: Run = {
        id: `run-${++seq}`,
        request,
        status: 'running',
        lastSeq: 0,
        createdAt: Date.now(),
        text: '',
      };
      return store.put('runs', run);
    },
    get(runId: string) {
      return store.get<Run>('runs', runId);
    },
    events() {
      return [];
    },
    async wait(runId: string) {
      return store.get<Run>('runs', runId)!;
    },
    cancel(runId: string) {
      const current = store.get<Run>('runs', runId)!;
      return store.put('runs', { ...current, status: 'cancelled' });
    },
  };
}

function findBareObjectSchemas(node: unknown, path = 'root'): string[] {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return [];
  const obj = node as Data;
  const issues: string[] = [];
  if (
    obj.type === 'object' &&
    (!obj.properties || typeof obj.properties !== 'object' || Array.isArray(obj.properties))
  ) {
    issues.push(path);
  }
  if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    for (const [key, child] of Object.entries(obj.properties as Data)) {
      issues.push(...findBareObjectSchemas(child, `${path}.properties.${key}`));
    }
  }
  if (obj.items) {
    issues.push(...findBareObjectSchemas(obj.items, `${path}.items`));
  }
  return issues;
}

test('create_flow and all built-in tools declare complete schemas with no bare { type: "object" }', async () => {
  const store = memoryStore();
  const runs = fakeRuns(store);
  const domains = createDomains(store, runs);
  try {
    const createTaskTool = botCallTools.find((tool) => tool.name === 'create_flow')!;
    ok(createTaskTool);
    equal(createTaskTool.inputSchema.additionalProperties, false);
    const defSchema = (createTaskTool.inputSchema.properties as Data).definition as Data;
    equal(defSchema, FLOW_DEFINITION_SCHEMA);
    equal(defSchema.additionalProperties, false);
    const defRequired = defSchema.required as string[];
    for (const key of ['name', 'goal', 'steps', 'output']) {
      ok(defRequired.includes(key), `create_flow definition should require ${key}`);
    }
    const defProps = defSchema.properties as Data;
    for (const key of [
      'name',
      'goal',
      'steps',
      'output',
      'completion',
      'inputFields',
      'outputMode',
      'inputPresets',
      'notifyPolicy',
      'silentWhenNoUpdate',
      'workspacePath',
      'permissionPolicy',
      'selection',
    ]) {
      ok(Object.hasOwn(defProps, key), `create_flow definition should declare ${key}`);
    }

    // Keep create_flow schema compact for Antigravity's 12 KB eager tool budget.
    ok(Buffer.byteLength(JSON.stringify(createTaskTool), 'utf8') < 4_500);

    // Prepare BOT and Task runs to inspect all dynamically exposed built-in tools.
    const root = mkdtempSync(join(tmpdir(), 'tidehand-schema-audit-'));
    try {
      const bot = (await domains.handlers['bots.save']({
        name: 'AuditBot',
        role: 'Audit',
        workspacePath: root,
      })) as { id: string };
      const { runId: botRunId } = (await domains.handlers['conversations.send']({
        botId: bot.id,
        text: 'Check tools',
        requestId: 'req-bot-tools',
      })) as { runId: string };
      const botPrepared = await domains.prepare(runs.get(botRunId)!);

      const task = (await domains.handlers['flows.save']({
        name: 'AuditTask',
        goal: 'Verify task tools',
        output: 'Report',
        silentWhenNoUpdate: true,
        workspacePath: root,
        permissionPolicy: 'workspace_auto',
        steps: [
          { id: 's1', instruction: 'Read workspace file', kind: 'tool', toolName: 'read_file' },
          { id: 's2', instruction: 'Call helper BOT', kind: 'object_call', targetBotId: bot.id },
        ],
      })) as { id: string };
      const { runId: taskRunId } = (await domains.handlers['flows.start']({
        flowId: task.id,
        requestId: 'req-task-tools',
        input: {},
      })) as { runId: string };
      const taskPrepared = await domains.prepare(runs.get(taskRunId)!);

      const allTools: ToolDefinition[] = [
        ...botCallTools,
        flowCallTool,
        ...(botPrepared.tools ?? []),
        ...(taskPrepared.tools ?? []),
      ];
      ok(allTools.some((tool) => tool.name === 'create_flow'));
      ok(allTools.some((tool) => tool.name === 'invoke_flow'));
      ok(allTools.some((tool) => tool.name === 'invoke_bot'));
      ok(allTools.some((tool) => tool.name === 'invoke_flow_tool'));

      for (const tool of allTools) {
        const bare = findBareObjectSchemas(tool.inputSchema, tool.name);
        equal(bare.length, 0, `Tool ${tool.name} has bare object schema(s): ${bare.join(', ')}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    await domains.close();
  }
});

test('create_flow validates full Task definition before prompting user approval and records step errorDetail', async () => {
  const store = memoryStore();
  const runs = fakeRuns(store);
  const domains = createDomains(store, runs);
  try {
    const bot = (await domains.handlers['bots.save']({ name: 'Planner', role: 'Helper', permissionPolicy: 'ask' })) as {
      id: string;
    };
    const { runId } = (await domains.handlers['conversations.send']({
      botId: bot.id,
      text: 'Create a task',
      requestId: 'req-prevalidate',
    })) as { runId: string };
    const run = runs.get(runId)!;
    const prepared = await domains.prepare(run);

    let approvalPrompts = 0;
    const recordedSteps: RunStep[] = [];
    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'attempt-1',
      phase() {},
      delta() {},
      recordStep(step) {
        recordedSteps.push(step);
      },
      ask: async () => {
        approvalPrompts++;
        return { decision: 'allow' };
      },
      callTool: async () => undefined,
    };

    // 1. Stringified definition (the exact Codex bug from #1518) must fail before approval with field + received type.
    await rejects(
      domains.callTool(execution, 'attempt-1', 'c-string', 'create_flow', {
        definition: '{"name":"Weekly Weather"}',
      }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'INVALID_FIELD' &&
        err.details?.field === 'definition' &&
        err.details?.received === 'string',
    );
    equal(approvalPrompts, 0);
    const stringStep = recordedSteps.at(-1)!;
    equal(stringStep.status, 'failed');
    equal(stringStep.error, 'INVALID_FIELD');
    match(stringStep.errorDetail ?? '', /definition:.*string/i);

    // 2. Missing required fields (`steps`, `output`) fail before approval.
    await rejects(
      domains.callTool(execution, 'attempt-1', 'c-missing-steps', 'create_flow', {
        definition: { name: 'Weather Check', goal: 'Check Beijing weather', output: 'Summary' },
      }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD' && err.details?.field === 'steps',
    );
    equal(approvalPrompts, 0);

    // 3. Unknown schedule key inside definition fails before approval with explicit hint.
    await rejects(
      domains.callTool(execution, 'attempt-1', 'c-schedule-key', 'create_flow', {
        definition: {
          name: 'Weather Check',
          goal: 'Check Beijing weather',
          steps: [{ instruction: 'Fetch weather' }],
          output: 'Short weather summary',
          schedule: '0 9 * * 0',
        },
      }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'INVALID_FIELD' &&
        err.details?.field === 'definition.schedule' &&
        typeof err.details?.hint === 'string' &&
        err.details.hint.includes('schedule'),
    );
    equal(approvalPrompts, 0);

    // 4. Invalid nested select field without options fails before approval.
    await rejects(
      domains.callTool(execution, 'attempt-1', 'c-bad-select', 'create_flow', {
        definition: {
          name: 'Weather Check',
          goal: 'Check weather',
          steps: [{ instruction: 'Check forecast' }],
          output: 'Forecast markdown',
          inputFields: [{ name: 'city', type: 'select', required: true }],
        },
      }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'INVALID_FIELD' && err.details?.field === 'inputFields.city.options',
    );
    equal(approvalPrompts, 0);

    // 5. Valid complete definition passes pre-validation, asks approval once, and saves Task v1.
    const created = (await domains.callTool(execution, 'attempt-1', 'c-valid', 'create_flow', {
      definition: {
        name: 'Beijing Sunday Weather',
        goal: 'Check Beijing weather forecast for Sunday',
        steps: [{ id: 'fetch', instruction: 'Search Beijing forecast and summarize temperature and rain risk.' }],
        output: 'Concise Markdown weather report',
        outputMode: 'markdown',
        notifyPolicy: 'always',
        silentWhenNoUpdate: false,
        permissionPolicy: 'ask',
        inputFields: [{ name: 'city', type: 'text', required: true, defaultValue: 'Beijing' }],
      },
    })) as { flowId: string; version: number };
    equal(approvalPrompts, 1);
    ok(created.flowId);
    equal(created.version, 1);
  } finally {
    await domains.close();
  }
});

test('formatToolErrorPayload and formatToolErrorText sanitize secrets, drop non-allowlisted keys, and cap size', () => {
  const dirty = new HostError('INVALID_FIELD', {
    field: 'definition.name',
    reason: 'Failed with Bearer supersecret_token_999 and sk-live1234567890abcdef and password=hunter2',
    hint: 'Provide a concise title',
    apiKey: 'sk-should-never-appear',
    rawPath: '/Users/private/.ssh/id_rsa',
    secret: 'top-secret',
  });
  const payload = formatToolErrorPayload(dirty);
  equal(payload.error, 'INVALID_FIELD');
  equal(payload.field, 'definition.name');
  equal('apiKey' in payload, false);
  equal('rawPath' in payload, false);
  equal('secret' in payload, false);
  const serialized = formatToolErrorText(dirty);
  equal(serialized.includes('supersecret_token_999'), false);
  equal(serialized.includes('sk-live1234567890abcdef'), false);
  equal(serialized.includes('hunter2'), false);
  equal(serialized.includes('id_rsa'), false);
  ok(serialized.includes('[REDACTED]'));
  ok(serialized.includes('definition.name'));

  // Non-HostError raw messages must never leak to models.
  const rawErr = new Error('ENOENT: /Users/alice/.env api_key=sk-secret999999999');
  const rawPayload = formatToolErrorPayload(rawErr, 'TOOL_EXECUTION_FAILED');
  equal(rawPayload.error, 'TOOL_EXECUTION_FAILED');
  equal(rawPayload.message.includes('/Users/alice'), false);
  equal(rawPayload.message.includes('sk-secret'), false);

  // Oversized details stay bounded <= 1200 chars and remain valid JSON.
  const huge = new HostError('INVALID_FIELD', {
    field: 'a'.repeat(300),
    reason: 'b'.repeat(1_000),
    hint: 'c'.repeat(1_000),
  });
  const bounded = formatToolErrorText(huge);
  ok(bounded.length <= 1200, `Expected <= 1200 chars, got ${bounded.length}`);
  const parsed = JSON.parse(bounded) as Data;
  equal(parsed.error, 'INVALID_FIELD');

  // Step error detail omits redundant output when no safe structured detail exists.
  equal(formatToolStepErrorDetail(new HostError('TOOL_APPROVAL_DENIED')), undefined);
  match(
    formatToolStepErrorDetail(
      new HostError('INVALID_FIELD', { field: 'output', reason: 'Required non-empty string' }),
    ) ?? '',
    /output: Required non-empty string/,
  );
});

test('validateToolArguments attaches field and reason details to MCP_INVALID_TOOL_INPUT', () => {
  let caught: HostError | undefined;
  try {
    validateToolArguments(
      { filter: { limit: 'ten' } },
      {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          filter: { type: 'object', properties: { limit: { type: 'integer' } } },
        },
      },
    );
  } catch (err) {
    if (err instanceof HostError) caught = err;
  }
  ok(caught);
  equal(caught.code, 'MCP_INVALID_TOOL_INPUT');
  equal(caught.details?.field, 'query');
  match(String(caught.details?.reason), /Missing required property/);
});

test('Codex runtime returns structured sanitized error details on item/tool/call so the model can self-correct', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-codex-tool-err-'));
  const scriptPath = join(root, 'fake-codex.mjs');
  const observedPath = join(root, 'observed.json');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
let threadId = 'thread-err-1';
let turnId = 'turn-err-1';
const results = {};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ id: msg.id, result: { userAgent: 'fake-codex' } });
  if (msg.method === 'account/read') return send({ id: msg.id, result: { account: { type: 'chatgpt', accountId: 'acct-1', email: 'test@example.com' } } });
  if (msg.method === 'model/list') return send({ id: msg.id, result: { data: [{ model: 'gpt-test', displayName: 'GPT Test' }] } });
  if (msg.method === 'thread/start') {
    results.createTaskSchema = msg.params.dynamicTools?.find(t => t.name === 'create_flow')?.inputSchema;
    return send({ id: msg.id, result: { thread: { id: threadId, ephemeral: true }, activePermissionProfile: { id: 'tidehand-restricted' } } });
  }
  if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: turnId } } });
    // First call passes invalid stringified definition.
    send({ id: 'call-bad', method: 'item/tool/call', params: { threadId, turnId, callId: 'c1', tool: 'create_flow', arguments: { definition: '{"name":"x"}' } } });
    return;
  }
  if (msg.id === 'call-bad') {
    results.badResponse = msg.result;
    // Also verify unknown tool still returns bare MODEL_TOOL_DENIED.
    send({ id: 'call-unauth', method: 'item/tool/call', params: { threadId, turnId, callId: 'c2', tool: 'unknown_tool', arguments: {} } });
    return;
  }
  if (msg.id === 'call-unauth') {
    results.unauthResponse = msg.result;
    writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify(results));
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'Recovered' } });
    send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } });
  }
});
`,
    { mode: 0o700 },
  );

  const processes = new ChildProcesses();
  const codex = createCodex(processes, join(root, 'profiles'), root);
  try {
    const conn: Connection = {
      id: '11111111-1111-4111-8111-111111111111',
      profileId: '11111111-1111-4111-8111-111111111111',
      authMode: 'subscription',
      version: 1,
      name: 'Codex Test',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      executable: scriptPath,
      accountFingerprint: undefined,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const inspected = await codex.inspectAccount!(conn);
    conn.accountFingerprint = inspected.fingerprint;

    const output = await codex.run({
      connection: conn,
      modelId: 'gpt-test',
      credentials: {},
      messages: [{ role: 'user', content: 'Create a task' }],
      tools: botCallTools,
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool(_callId, _name, args) {
        if (typeof args.definition !== 'object' || !args.definition || Array.isArray(args.definition)) {
          throw new HostError('INVALID_FIELD', {
            field: 'definition',
            expected: 'object',
            received: typeof args.definition,
            reason: `Expected a JSON object (received ${typeof args.definition})`,
            secretToken: 'sk-should-be-dropped',
          });
        }
        return { ok: true };
      },
      async ask() {
        return {};
      },
    });

    equal(output.text, 'Recovered');
    const observed = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(observedPath, 'utf8'))) as {
      createTaskSchema: Data;
      badResponse: { success: boolean; contentItems: Array<{ text: string }> };
      unauthResponse: { success: boolean; contentItems: Array<{ text: string }> };
    };
    ok(observed.createTaskSchema?.properties);
    equal(observed.badResponse.success, false);
    const badParsed = JSON.parse(observed.badResponse.contentItems[0]!.text) as Data;
    equal(badParsed.error, 'INVALID_FIELD');
    equal(badParsed.field, 'definition');
    equal(badParsed.received, 'string');
    match(String(badParsed.message), /definition/i);
    equal('secretToken' in badParsed, false);
    equal(observed.unauthResponse.success, false);
    equal(observed.unauthResponse.contentItems[0]!.text, 'MODEL_TOOL_DENIED');
  } finally {
    codex.close?.();
    processes.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('piProxy and ACP controlled tool bridge propagate sanitized HostError details to models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bridge-err-'));
  const baseInput: RuntimeInput = {
    connection: {
      id: '22222222-2222-4222-8222-222222222222',
      version: 1,
      name: 'Test',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: 'http://127.0.0.1:1',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    modelId: 'test-model',
    credentials: {},
    messages: [{ role: 'user', content: 'Hi' }],
    tools: botCallTools,
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    async callTool() {
      throw new HostError('INVALID_FIELD', {
        field: 'outputMode',
        reason: 'Must be one of: markdown, json, table',
        allowedValues: ['markdown', 'json', 'table'],
        password: 'leaked-password',
      });
    },
    async ask() {
      return {};
    },
  };

  // 1. ACP controlled tool bridge (shared by Claude, OpenCode, Antigravity, ACP plugins).
  const bridge = await createControlledToolBridge(dir, baseInput, { maxEagerBytes: 100 });
  const proc = spawn(process.execPath, [bridge.scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const nextFrame = () =>
      new Promise<Data>((resolve, reject) => {
        rl.once('line', (line) => resolve(JSON.parse(line) as Data));
        proc.once('exit', (code) => reject(new Error(`Bridge exited ${code}`)));
      });

    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    await nextFrame();

    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    const listResp = await nextFrame();
    const listedTools = ((listResp.result as Data).tools as ToolDefinition[]) ?? [];
    for (const tool of listedTools) {
      equal(findBareObjectSchemas(tool.inputSchema, tool.name).length, 0);
    }

    // Invoke deferred create_flow via tidehand_run_tool to verify structured error propagation.
    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'tidehand_run_tool', arguments: { name: 'create_flow', arguments: { definition: {} } } },
      })}\n`,
    );
    const callResp = await nextFrame();
    const callResult = callResp.result as { isError?: boolean; content: Array<{ text: string }> };
    equal(callResult.isError, true);
    const parsedErr = JSON.parse(callResult.content[0]!.text) as Data;
    equal(parsedErr.error, 'INVALID_FIELD');
    equal(parsedErr.field, 'outputMode');
    match(String(parsedErr.message), /outputMode/);
    equal('password' in parsedErr, false);
  } finally {
    proc.kill('SIGTERM');
    bridge.close();
  }

  // 2. piProxy `/tool` endpoint error payload (after a chat/completions start sets `started = true`).
  const upstreamServer = (await import('node:http')).createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const addr = upstreamServer.address() as { port: number };
  const proxy = await piProxy({
    ...baseInput,
    connection: { ...baseInput.connection, baseUrl: `http://127.0.0.1:${addr.port}` },
  });
  try {
    const startRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
    });
    equal(startRes.status, 200);
    await startRes.text();

    const toolRes = await fetch(`${proxy.baseUrl}/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'call-pi-1', name: 'tidehand_0', input: { definition: {} } }),
    });
    equal(toolRes.status, 200);
    const body = (await toolRes.json()) as { result: Data };
    equal(body.result.error, 'INVALID_FIELD');
    equal(body.result.field, 'outputMode');
    match(String(body.result.message), /outputMode/);
    equal('password' in body.result, false);
  } finally {
    proxy.close();
    upstreamServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
