import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type ModelSelection, type Store } from '../../shared/host';
import { isWorkspaceInstructionsReadByCli } from '../context/workspace-instructions-snapshot';
import { AcpUpdateTranslator, executeAcpTurn } from './acp/index';
import { isMidTurnAutoFallbackEligibleCode } from './dispatch-diagnostics';
import { createModels } from './index';
import { defaultInlineImagePreprocessor } from './inline-image-preprocessor';
import { attachPiErrorPhase, createPi } from './pi';
import { ChildProcesses } from './process';
import { isStepRelayEligibleCutoffCode } from './step-relay';
import { RunError, type Connection, type Runtime, type RuntimeInput } from './types';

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

function makeFakeAcpConnection(): Connection {
  return {
    id: 'conn-acp-test',
    version: 1,
    kind: 'opencode',
    name: 'Fake ACP',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeMinimalPngBytes(): Buffer {
  // Valid 1x1 PNG signature + IHDR chunk (24+ bytes)
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
  ]);
}

test('inline image preprocessor detects actual magic-byte MIME on passthrough branch', async () => {
  const pngBytes = makeMinimalPngBytes();
  const result = await defaultInlineImagePreprocessor.prepareBuffer({
    raw: pngBytes,
    path: '/tmp/mislabeled.jpg',
    name: 'mislabeled.jpg',
    mimeType: 'image/jpeg',
    maxBytes: 1024 * 1024,
  });
  ok('base64' in result, 'Expected inline base64 result');
  equal(result.downscaled, false);
  equal(result.mimeType, 'image/png', 'Passthrough branch must override mislabeled JPEG MIME with detected PNG MIME');
});

test('ACP driver maps stopReason refusal to MODEL_CONTENT_FILTERED', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-refusal-'));
  const scriptPath = join(dir, 'fake-acp-refusal.mjs');
  await writeFile(
    scriptPath,
    `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-refusal', configOptions: [{ id: 'model', currentValue: 'test-model' }] } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } }) + '\\n');
  }
});
`,
    'utf8',
  );
  const processes = new ChildProcesses();
  try {
    const input: RuntimeInput = {
      connection: makeFakeAcpConnection(),
      modelId: 'test-model',
      credentials: {},
      messages: [{ role: 'user', content: 'test' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    };
    await rejects(
      executeAcpTurn(processes, input, {
        profileId: 'test-refusal',
        prepareSpawn: async (tmp) => ({
          command: process.execPath,
          args: [scriptPath],
          cwd: tmp,
          env: process.env,
        }),
      }),
      (err: unknown) => err instanceof RunError && err.code === 'MODEL_CONTENT_FILTERED',
      'ACP stopReason=refusal must map to MODEL_CONTENT_FILTERED instead of MODEL_QUOTA_EXHAUSTED',
    );
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP explicit _session/steering returns false instead of throwing when rejected by agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-steer-'));
  const scriptPath = join(dir, 'fake-acp-steer.mjs');
  await writeFile(
    scriptPath,
    `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
let pendingPromptId = null;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: { steering: true } },
      },
    }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-steer', configOptions: [{ id: 'model', currentValue: 'test-model' }] } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
  } else if (msg.method === '_session/steering') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'steering rejected' } }) + '\\n');
    if (pendingPromptId !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } }) + '\\n');
      pendingPromptId = null;
    }
  }
});
`,
    'utf8',
  );
  const processes = new ChildProcesses();
  try {
    let steerResult: boolean | undefined;
    let steerPromise: Promise<void> | undefined;
    const input: RuntimeInput = {
      connection: makeFakeAcpConnection(),
      modelId: 'test-model',
      credentials: {},
      messages: [{ role: 'user', content: 'start' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      onSteerReady: (fn) => {
        if (fn && !steerPromise) {
          steerPromise = fn({ role: 'user', content: 'follow-up' }).then((res) => {
            steerResult = res;
          });
        }
      },
      callTool: async () => ({}),
      ask: async () => ({}),
    };
    await executeAcpTurn(processes, input, {
      profileId: 'test-steer',
      prepareSpawn: async (tmp) => ({
        command: process.execPath,
        args: [scriptPath],
        cwd: tmp,
        env: process.env,
      }),
    });
    ok(steerPromise, 'Expected onSteerReady callback to be invoked');
    await steerPromise;
    equal(steerResult, false, 'Rejected _session/steering must return false so caller falls back to queue');
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('AcpUpdateTranslator inserts paragraph separator between agent_thought_chunk updates with different messageIds', () => {
  const chunks: string[] = [];
  const translator = new AcpUpdateTranslator({
    onAccepted: () => {},
    onDelta: () => {},
    onReasoningDelta: (chunk) => chunks.push(chunk),
    onUsage: () => {},
    onLoopDetected: () => {},
  });

  translator.handle({
    sessionUpdate: 'agent_thought_chunk',
    messageId: 'msg-1',
    content: { type: 'text', text: '**Step 1**' },
  });
  translator.handle({
    sessionUpdate: 'agent_thought_chunk',
    messageId: 'msg-1',
    content: { type: 'text', text: ' checking files' },
  });
  translator.handle({
    sessionUpdate: 'agent_thought_chunk',
    messageId: 'msg-2',
    content: { type: 'text', text: '**Step 2**' },
  });

  equal(chunks.join(''), '**Step 1** checking files\n\n**Step 2**');
});

test('MODEL_PAYMENT_REQUIRED rejects connection while MODEL_QUOTA_EXHAUSTED keeps other models on multi-model connection eligible consistently across unexecuted and mid-turn paths', async () => {
  equal(isStepRelayEligibleCutoffCode('MODEL_PAYMENT_REQUIRED'), true);
  equal(isStepRelayEligibleCutoffCode('MODEL_QUOTA_EXHAUSTED'), true);
  equal(isMidTurnAutoFallbackEligibleCode('MODEL_PAYMENT_REQUIRED'), true);
  equal(isMidTurnAutoFallbackEligibleCode('MODEL_QUOTA_EXHAUSTED'), true);

  async function runFallbackScenario(params: {
    errorCode: 'MODEL_PAYMENT_REQUIRED' | 'MODEL_QUOTA_EXHAUSTED';
    phase: 'unexecuted' | 'mid-turn';
    primaryModelBAlsoFails?: boolean;
  }) {
    const store = memoryStore();
    const secrets = new Map<string, string>();
    const attemptedModels: string[] = [];
    const run: Runtime['run'] = async (input) => {
      attemptedModels.push(`${input.connection.name}/${input.modelId}`);
      if (params.phase === 'mid-turn') {
        input.sent();
        input.accepted();
      }
      if (input.connection.name === 'Primary' && (input.modelId === 'model-a' || params.primaryModelBAlsoFails)) {
        if (params.phase === 'unexecuted') {
          throw new RunError(params.errorCode, 'unexecuted', true);
        }
        throw new RunError(params.errorCode, 'failed', false);
      }
      if (params.phase === 'unexecuted') {
        input.sent();
        input.accepted();
      }
      return { text: `recovered-${input.connection.name}/${input.modelId}` };
    };
    const models = createModels(
      store,
      {
        get: async (id) => secrets.get(id),
        set: async (id, value) => {
          secrets.set(id, value);
        },
        remove: async (id) => {
          secrets.delete(id);
        },
      },
      {
        runtimes: {
          pi: {
            tools: true,
            catalog: async () => [
              { modelId: 'model-a', name: 'Model A' },
              { modelId: 'model-b', name: 'Model B' },
            ],
            run: async (input) => {
              if (input.messages[0]?.content === 'Reply with OK.') {
                input.sent();
                input.accepted();
                return { text: 'OK' };
              }
              return run(input);
            },
          },
        },
      },
    );
    try {
      const api = async <T = Data>(cmd: string, payload: Data = {}) =>
        (await models.handlers[`models.${cmd}`]!(payload)) as T;

      const primary = await api<{ id: string }>('saveConnection', {
        kind: 'pi',
        name: 'Primary',
        baseUrl: 'http://127.0.0.1:5911/v1',
        apiKey: 'k-primary',
      });
      const backup = await api<{ id: string }>('saveConnection', {
        kind: 'pi',
        name: 'Backup',
        baseUrl: 'http://127.0.0.1:5912/v1',
        apiKey: 'k-backup',
      });
      await api('saveManualModel', { connectionId: primary.id, modelId: 'model-a', name: 'A' });
      await api('saveManualModel', { connectionId: primary.id, modelId: 'model-b', name: 'B' });
      await api('saveManualModel', { connectionId: backup.id, modelId: 'model-c', name: 'C' });
      await api('test', { connectionId: primary.id, modelId: 'model-a' });
      await api('test', { connectionId: backup.id, modelId: 'model-c' });
      await api('setHandoffPolicy', { policy: 'trust_configured_routes' });

      const route = await api<{ id: string }>('saveRoute', {
        kind: 'modelRoute',
        name: `Route ${params.errorCode} ${params.phase}`,
        strategy: 'order',
        autoFallback: true,
        candidates: [
          { connectionId: primary.id, modelId: 'model-a' },
          { connectionId: primary.id, modelId: 'model-b' },
          { connectionId: backup.id, modelId: 'model-c' },
        ],
      });
      const selection: ModelSelection = { kind: 'modelRoute', routeId: route.id };
      const exec: Execution = {
        run: {
          id: `run-${params.errorCode}-${params.phase}`,
          request: {
            requestId: `req-${params.errorCode}-${params.phase}`,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-1' },
            target: {},
          },
          status: 'preparing',
          lastSeq: 0,
          createdAt: 100,
          text: '',
        },
        prepared: {
          selection,
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'Run task' }],
        },
        signal: new AbortController().signal,
        attempt: () => 'att-1',
        delta: () => {},
        phase: () => {},
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      };

      const out = await models.execute(exec);
      return { out, attemptedModels };
    } finally {
      await models.close?.();
    }
  }

  // Account-level payment failure rejects the entire connection on both unexecuted and mid-turn paths.
  for (const phase of ['unexecuted', 'mid-turn'] as const) {
    const res = await runFallbackScenario({ errorCode: 'MODEL_PAYMENT_REQUIRED', phase });
    equal(res.out.text, 'recovered-Backup/model-c');
    deepEqual(
      res.attemptedModels,
      ['Primary/model-a', 'Backup/model-c'],
      `MODEL_PAYMENT_REQUIRED (${phase}) must reject Primary connection and skip Primary/model-b`,
    );
  }

  // Model-level quota exhaustion excludes only the failed candidate on both unexecuted and mid-turn paths,
  // preserving sibling models with independent quota on the same multi-model connection.
  for (const phase of ['unexecuted', 'mid-turn'] as const) {
    const sameConnRes = await runFallbackScenario({ errorCode: 'MODEL_QUOTA_EXHAUSTED', phase });
    equal(sameConnRes.out.text, 'recovered-Primary/model-b');
    deepEqual(
      sameConnRes.attemptedModels,
      ['Primary/model-a', 'Primary/model-b'],
      `MODEL_QUOTA_EXHAUSTED (${phase}) must not blacklist other available models on the same connection`,
    );

    const backupRes = await runFallbackScenario({
      errorCode: 'MODEL_QUOTA_EXHAUSTED',
      phase,
      primaryModelBAlsoFails: true,
    });
    equal(backupRes.out.text, 'recovered-Backup/model-c');
    deepEqual(backupRes.attemptedModels, ['Primary/model-a', 'Primary/model-b', 'Backup/model-c']);
  }
});

test('isWorkspaceInstructionsReadByCli recognizes antigravity native AGENTS.md loading', () => {
  equal(
    isWorkspaceInstructionsReadByCli({
      runtimeKind: 'antigravity',
      nativeWorkspaceEnabled: true,
      workspacePath: '/tmp/sample-ws',
      docFileName: 'AGENTS.md',
    }),
    true,
    'antigravity runtime must deduplicate AGENTS.md when native workspace mode is enabled',
  );
  equal(
    isWorkspaceInstructionsReadByCli({
      runtimeKind: 'antigravity',
      nativeWorkspaceEnabled: true,
      workspacePath: '/tmp/sample-ws',
      docFileName: 'CLAUDE.md',
    }),
    false,
  );
});

test('Pi runtime attaches structured diagnostic phase tool_execution on unexpected exit during active tool without embedding raw count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-pi-exit-'));
  const scriptPath = join(dir, 'fake-pi-crash.mjs');
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const port = (upstream.address() as { port: number }).port;

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'set_model', success: true, data: { id: msg.modelId, provider: msg.provider } }) + '\\n');
  } else if (msg.type === 'set_auto_retry' || msg.type === 'set_auto_compaction') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: msg.type, success: true, data: {} }) + '\\n');
  } else if (msg.type === 'prompt') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'run_shell', args: { command: 'sleep 10' } }) + '\\n');
    setTimeout(() => process.exit(1), 15);
  }
});
`,
    { mode: 0o755 },
  );

  const processes = new ChildProcesses();
  const runtime = createPi(processes, join(dir, 'pi-sessions'), async () => scriptPath);
  try {
    const conn: Connection = {
      id: '00000000-0000-0000-0000-000000000001',
      version: 1,
      kind: 'pi',
      name: 'Fake Pi',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai-chat',
      executable: scriptPath,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      createdAt: 1,
      updatedAt: 1,
    };
    let caught: unknown;
    try {
      await runtime.run({
        connection: conn,
        modelId: 'test-model',
        credentials: { apiKey: 'test-key' },
        messages: [{ role: 'user', content: 'run tool' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });
    } catch (err) {
      caught = err;
    }
    ok(caught instanceof HostError, `Expected HostError, got ${String(caught)}`);
    equal(
      caught.details?.phase,
      'tool_execution',
      `Expected structured details.phase="tool_execution" on unexpected exit during active tool, got ${JSON.stringify(caught.details)}`,
    );
    const protoMsg = typeof caught.details?.protocolMessage === 'string' ? caught.details.protocolMessage : '';
    ok(
      !/\b1\s+unsettled\b/i.test(protoMsg),
      'Must not embed raw unsettled tool counts into user-facing/protocol error text',
    );
  } finally {
    await processes.close();
    upstream.closeAllConnections?.();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('attachPiErrorPhase preserves RunError outcome and retryable metadata when attaching phase', () => {
  const originalRunErr = new RunError('MODEL_RUNTIME_FAILED', 'failed', true, { reason: 'exit_1' });
  const enrichedRunErr = attachPiErrorPhase(originalRunErr, 'tool_execution');
  ok(enrichedRunErr instanceof RunError, 'Expected RunError to remain a RunError instance');
  equal(enrichedRunErr.code, 'MODEL_RUNTIME_FAILED');
  equal(enrichedRunErr.outcome, 'failed');
  equal(enrichedRunErr.retryable, true);
  equal(enrichedRunErr.details?.reason, 'exit_1');
  equal(enrichedRunErr.details?.phase, 'tool_execution');

  const originalHostErr = new HostError('MODEL_RUNTIME_EXITED', { exitCode: 1 });
  const enrichedHostErr = attachPiErrorPhase(originalHostErr, 'tool_execution');
  ok(enrichedHostErr instanceof HostError);
  equal(enrichedHostErr instanceof RunError, false);
  equal(enrichedHostErr.details?.exitCode, 1);
  equal(enrichedHostErr.details?.phase, 'tool_execution');
});
