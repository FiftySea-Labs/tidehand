import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Item, type Store } from '../../shared/host';
import {
  OPENCODE_EAGER_TOOL_CAP,
  OPENCODE_FREE_FALLBACK_MODELS,
  isFreeOpenCodeModel,
  isOpenCodeGoModel,
  isOpenCodeZenModel,
  sortOpenCodeModels,
} from '../../shared/opencode-models';
import {
  DiagnosticsLogger,
  createLogger,
  getGlobalDiagnosticsLogger,
  setGlobalDiagnosticsLogger,
  withLogContext,
} from '../diagnostics/logger';
import { createModels } from './index';
import { classifyOpenCodePromptError, createOpenCode } from './opencode';
import { AcpSessionPool, executeAcpTurn } from './acp';
import { ChildProcesses, ProtocolError } from './process';
import { readExternalConnectionQuota, supportsConnectionQuota } from './quota-providers';
import type { Connection, Runtime, RuntimeInput } from './types';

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

async function createFakeOpenCodeCli(dir: string): Promise<string> {
  const fakeCli = join(dir, 'fake-opencode');
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
let mcpServer;
let activeModel = 'opencode/deepseek-v4.1-flash-free';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');

lines.on('line', async line => {
  const frame = JSON.parse(line);
  if (!frame.method) return;
  if (frame.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
  }
  if (frame.method === 'session/new') {
    mcpServer = frame.params.mcpServers?.[0];
    return send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId: 'oc-sess-1',
        configOptions: [{
          id: 'model',
          currentValue: activeModel,
          options: [
            {
              group: 'opencode',
              name: 'OpenCode Zen',
              options: [
                { value: 'opencode/claude-opus-4-6', name: 'Claude Opus 4.6' },
                { value: 'opencode/trial-x', name: 'Trial X Free' },
                { value: 'opencode/minimax-m2.5-free', name: 'MiniMax M2.5 Free' },
                { value: 'opencode/big-pickle', name: 'Big Pickle' },
                { value: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free' },
              ],
            },
            {
              group: 'opencode-go',
              name: 'OpenCode Go',
              options: [
                { value: 'opencode-go/glm-5', name: 'GLM-5' },
              ],
            },
          ],
        }],
      },
    });
  }
  if (frame.method === 'session/set_config_option') {
    if (frame.params.configId === 'model') {
      activeModel = frame.params.value;
    }
    return send({
      jsonrpc: '2.0',
      id: frame.id,
      result: { configOptions: [{ id: 'model', currentValue: activeModel }] },
    });
  }
  if (frame.method === 'session/prompt') {
    const promptText = frame.params.prompt?.[0]?.text ?? '';
    if (promptText.includes('TRIGGER_FREE_LIMIT')) {
      return send({
        jsonrpc: '2.0',
        id: frame.id,
        error: {
          code: -32603,
          message: 'Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
          data: {
            service: 'session',
            errorName: 'provider.free-limit',
            status: 429,
            retryAfterMs: 81015000,
          },
        },
      });
    }
    let mcpInfo = '';
    if (mcpServer && promptText.includes('CHECK_TOOLS')) {
      const child = spawn(mcpServer.command, mcpServer.args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const mcpLines = createInterface({ input: child.stdout });
      const pending = new Map();
      mcpLines.on('line', l => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
      const callMcp = (id, method, params) => new Promise(resolve => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
      });
      await callMcp(1, 'initialize', {});
      const listRes = await callMcp(2, 'tools/list', {});
      const tools = listRes.result.tools;
      const runOverflow = await callMcp(3, 'tools/call', {
        name: 'tidehand_run_tool',
        arguments: { name: 'tool_105', arguments: { probe: 'ok' } },
      });
      child.kill();
      mcpInfo = JSON.stringify({
        eagerCount: tools.length,
        hasDescribe: tools.some(t => t.name === 'tidehand_describe_tool'),
        hasRun: tools.some(t => t.name === 'tidehand_run_tool'),
        overflowResult: runOverflow.result.content[0].text,
      });
    }
    const payload = JSON.stringify({
      model: activeModel,
      apiKey: process.env.OPENCODE_API_KEY ?? '',
      xdgConfig: process.env.XDG_CONFIG_HOME ?? '',
      mcpInfo,
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'oc-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { text: payload } },
      },
    });
    return send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
  }
});
`,
  );
  await chmod(fakeCli, 0o755);
  return fakeCli;
}

test('opencode model helpers classify free Zen vs paid Zen/Go models and sort recommended first', () => {
  assert.equal(isOpenCodeZenModel('opencode/beam-free'), true);
  assert.equal(isOpenCodeZenModel('opencode/big-pickle'), true);
  assert.equal(isOpenCodeZenModel('opencode-go/glm-5'), false);
  assert.equal(isOpenCodeGoModel('opencode-go/glm-5'), true);

  assert.equal(isFreeOpenCodeModel('opencode/beam-free'), true);
  assert.equal(isFreeOpenCodeModel('opencode/big-pickle'), true);
  assert.equal(isFreeOpenCodeModel('opencode/future-model-free'), true);
  assert.equal(isFreeOpenCodeModel('opencode/claude-opus-4-6'), false);
  assert.equal(isFreeOpenCodeModel('opencode/trial-x'), false);
  assert.equal(isFreeOpenCodeModel('opencode-go/glm-5'), false);
  assert.equal(isFreeOpenCodeModel('openai/gpt-5-free'), false);
  // Fallback models must match live catalog and not invent unsupported effort suffixes.
  assert.equal(
    OPENCODE_FREE_FALLBACK_MODELS.every((item) => !item.efforts),
    true,
  );

  const sorted = sortOpenCodeModels([
    { modelId: 'opencode/claude-opus-4-6', name: 'Claude Opus 4.6' },
    { modelId: 'opencode/minimax-m2.5-free', name: 'MiniMax M2.5 Free' },
    { modelId: 'opencode/big-pickle', name: 'Big Pickle' },
    { modelId: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free' },
  ]);
  assert.deepEqual(
    sorted.map((item) => item.modelId),
    [
      'opencode/deepseek-v4.1-flash-free',
      'opencode/big-pickle',
      'opencode/minimax-m2.5-free',
      'opencode/claude-opus-4-6',
    ],
  );
});

test('classifyOpenCodePromptError maps ProtocolError payloads and strings for free-limit, deprecated, unavailable, region, go-quota, auth, and 429 failures', () => {
  const freeLimitProto = new ProtocolError(
    'session/prompt',
    -32603,
    'Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.',
    { service: 'session', errorName: 'provider.free-limit', status: 429, retryAfterMs: 81015000 },
  );
  const freeLimitErr = classifyOpenCodePromptError(freeLimitProto);
  assert.equal(freeLimitErr.code, 'MODEL_OPENCODE_FREE_LIMIT');
  assert.equal(freeLimitErr.details?.protocolCode, -32603);
  assert.equal(freeLimitErr.details?.retryAfterMs, 81015000);
  assert.match(String(freeLimitErr.details?.protocolMessage ?? ''), /Free usage limit reached/u);

  const deprecatedProto = new ProtocolError(
    'session/prompt',
    -32603,
    'Internal error: Model beam-free has been deprecated.',
    { service: 'session', errorName: 'provider.invalid-request' },
  );
  assert.equal(classifyOpenCodePromptError(deprecatedProto).code, 'MODEL_NOT_FOUND');

  const noRouteProto = new ProtocolError(
    'session/prompt',
    -32603,
    'Internal error: Model unavailable: opencode/glm-5.3-flash-free',
    { service: 'session', errorName: 'provider.no-route' },
  );
  const noRouteErr = classifyOpenCodePromptError(noRouteProto);
  assert.equal(noRouteErr.code, 'MODEL_UPSTREAM_TEMPORARY');
  assert.equal(noRouteErr.retryable, true);

  const authProto = new ProtocolError('session/prompt', -32000, 'Authentication required');
  assert.equal(classifyOpenCodePromptError(authProto).code, 'MODEL_AUTH_FAILED');

  assert.equal(
    classifyOpenCodePromptError('FreeUsageLimitError: provider.free-limit exceeded')?.code,
    'MODEL_OPENCODE_FREE_LIMIT',
  );
  assert.equal(
    classifyOpenCodePromptError('This model is not available in your country')?.code,
    'MODEL_OPENCODE_REGION_UNAVAILABLE',
  );
  assert.equal(
    classifyOpenCodePromptError('GoUsageLimitError: monthly budget exhausted')?.code,
    'MODEL_QUOTA_EXHAUSTED',
  );
  assert.equal(classifyOpenCodePromptError('ACP -32000: invalid API key')?.code, 'MODEL_AUTH_FAILED');
  assert.equal(classifyOpenCodePromptError('HTTP 429 too many requests')?.code, 'MODEL_RATE_LIMITED');
  assert.equal(classifyOpenCodePromptError('random internal error').code, 'MODEL_PROVIDER_FAILED');

  // Secrets in protocol messages must be redacted on both ProtocolError and classified RunError,
  // and snake_case retry_after_ms is normalized to retryAfterMs.
  const secretToken = 'sk-ant-api03-SECRETTOKEN1234567890abcdef';
  const secretProto = new ProtocolError(
    'session/prompt',
    -32603,
    `Upstream failure with Authorization: Bearer ${secretToken}`,
    { errorName: 'provider.rate-limit', retry_after_ms: 45_000 },
  );
  assert.equal(secretProto.protocolMessage?.includes(secretToken), false);
  const classifiedSecret = classifyOpenCodePromptError(secretProto);
  assert.equal(classifiedSecret.code, 'MODEL_RATE_LIMITED');
  assert.equal(classifiedSecret.details?.retryAfterMs, 45_000);
  assert.equal(String(classifiedSecret.details?.protocolMessage ?? '').includes(secretToken), false);
});

test('OpenCode runtime supports anonymous free catalog/run, blocks paid models without key, strips inherited OPENCODE_API_KEY, and enforces 96-tool cap', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-opencode-free-'));
  const processes = new ChildProcesses();
  const previousEnvKey = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = 'sk-leaked-from-host-shell';
  t.after(async () => {
    if (previousEnvKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previousEnvKey;
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  });

  const fakeCli = await createFakeOpenCodeCli(dir);
  const opencode = createOpenCode(processes, join(dir, 'sessions'));
  const freeConnection: Connection = {
    id: '22222222-2222-4222-8222-222222222222',
    version: 1,
    name: 'OpenCode · Free',
    kind: 'opencode',
    presetId: 'opencode',
    authMode: 'free',
    enabled: true,
    identityEpoch: 1,
    executable: fakeCli,
    configStatus: 'passed',
    catalogStatus: 'unverified',
    authStatus: 'unverified',
  };

  // 1. Catalog in free mode filters out paid Zen/Go models and sorts recommended free models first.
  const freeCatalog = await opencode.catalog!(freeConnection, {});
  assert.deepEqual(
    freeCatalog.map((item) => item.modelId),
    ['opencode/deepseek-v4.1-flash-free', 'opencode/big-pickle', 'opencode/minimax-m2.5-free'],
  );

  // 2. Catalog with an API key includes paid Zen and Go models too.
  const paidCatalog = await opencode.catalog!({ ...freeConnection, authMode: 'api-key' }, { apiKey: 'oc-live-key' });
  assert.equal(
    paidCatalog.some((item) => item.modelId === 'opencode/claude-opus-4-6'),
    true,
  );
  assert.equal(
    paidCatalog.some((item) => item.modelId === 'opencode-go/glm-5'),
    true,
  );

  // 3. Running a free model works with empty credentials, blanks inherited OPENCODE_API_KEY,
  //    isolates XDG_CONFIG_HOME, and never appends `/effort` to the model ID.
  const freeRun = await opencode.run({
    connection: freeConnection,
    modelId: 'opencode/big-pickle',
    effort: 'high',
    credentials: {},
    messages: [{ role: 'user', content: 'Hello free model' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });
  const freePayload = JSON.parse(freeRun.text ?? '{}') as { model: string; apiKey: string; xdgConfig: string };
  assert.equal(freePayload.model, 'opencode/big-pickle');
  assert.equal(freePayload.apiKey, '');
  assert.ok(freePayload.xdgConfig.endsWith('xdg-config'));
  assert.notEqual(freePayload.xdgConfig, process.env.XDG_CONFIG_HOME);

  // 3b. When resolveManaged is supplied and connection has no override, OpenCode always
  //     delegates to resolveManaged instead of bypassing signature checks via PATH discovery.
  let managedCalls = 0;
  const managedOpenCode = createOpenCode(processes, join(dir, 'sessions-managed'), async () => {
    managedCalls++;
    return fakeCli;
  });
  const managedCatalog = await managedOpenCode.catalog!({ ...freeConnection, executable: undefined }, {});
  assert.equal(managedCalls, 1);
  assert.equal(managedCatalog.length, 3);

  // 4. Running a paid Zen or Go model without an API key fails closed with MODEL_AUTH_REQUIRED.
  await assert.rejects(
    opencode.run({
      connection: freeConnection,
      modelId: 'opencode/claude-opus-4-6',
      credentials: {},
      messages: [{ role: 'user', content: 'Should fail' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_REQUIRED',
  );
  await assert.rejects(
    opencode.run({
      connection: freeConnection,
      modelId: 'opencode-go/glm-5',
      credentials: {},
      messages: [{ role: 'user', content: 'Should fail' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    }),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_REQUIRED',
  );

  // 5. Running an OpenCode Go model with an API key injects OPENCODE_API_KEY.
  const goRun = await opencode.run({
    connection: { ...freeConnection, authMode: 'api-key' },
    modelId: 'opencode-go/glm-5',
    credentials: { apiKey: 'oc-go-secret' },
    messages: [{ role: 'user', content: 'Hello Go' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });
  const goPayload = JSON.parse(goRun.text ?? '{}') as { model: string; apiKey: string };
  assert.equal(goPayload.model, 'opencode-go/glm-5');
  assert.equal(goPayload.apiKey, 'oc-go-secret');

  // 6. Tool budget guard projects >96 tools behind tidehand_describe_tool + tidehand_run_tool.
  const manyTools: NonNullable<RuntimeInput['tools']> = Array.from({ length: 110 }, (_, index) => ({
    name: `tool_${index}`,
    description: `Synthetic tool ${index}`,
    inputSchema: { type: 'object', properties: { probe: { type: 'string' } } },
  }));
  const calledTools: Array<{ name: string; input: Record<string, unknown> }> = [];
  const toolRun = await opencode.run({
    connection: freeConnection,
    modelId: 'opencode/deepseek-v4.1-flash-free',
    credentials: {},
    messages: [{ role: 'user', content: 'CHECK_TOOLS' }],
    tools: manyTools,
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    async callTool(_id, name, input) {
      calledTools.push({ name, input });
      return { invoked: name, probe: input.probe };
    },
    ask: async () => ({}),
  });
  const toolPayload = JSON.parse(toolRun.text ?? '{}') as { mcpInfo: string };
  const mcpInfo = JSON.parse(toolPayload.mcpInfo) as {
    eagerCount: number;
    hasDescribe: boolean;
    hasRun: boolean;
    overflowResult: string;
  };
  assert.equal(mcpInfo.eagerCount, OPENCODE_EAGER_TOOL_CAP);
  assert.equal(mcpInfo.hasDescribe, true);
  assert.equal(mcpInfo.hasRun, true);
  assert.deepEqual(calledTools, [{ name: 'tool_105', input: { probe: 'ok' } }]);
  assert.match(mcpInfo.overflowResult, /tool_105/);

  // 7. End-to-end JSON-RPC free-limit error classifies as MODEL_OPENCODE_FREE_LIMIT (never swallowed
  //    as MODEL_PROTOCOL_ERROR) and correlates the protocol warning to the active runId.
  const previousLogger = getGlobalDiagnosticsLogger();
  const testLogger = new DiagnosticsLogger({ level: 'debug' });
  setGlobalDiagnosticsLogger(testLogger);
  try {
    await assert.rejects(
      withLogContext({ runId: 'run-oc-free-limit-1' }, () =>
        opencode.run({
          connection: freeConnection,
          modelId: 'opencode/deepseek-v4.1-flash-free',
          credentials: {},
          messages: [{ role: 'user', content: 'TRIGGER_FREE_LIMIT' }],
          tools: [],
          sessionMode: 'new_ephemeral',
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      ),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_OPENCODE_FREE_LIMIT' && err.details?.retryAfterMs === 81015000,
    );
    const runLogs = testLogger.queryRunLogs('run-oc-free-limit-1');
    const protoLog = runLogs.records.find((entry) => entry.scope === 'models:process');
    assert.ok(protoLog, 'Expected models:process protocol error warning to correlate with active runId');
    assert.match(String(protoLog.data?.protocolMessage ?? ''), /Free usage limit reached/u);
  } finally {
    setGlobalDiagnosticsLogger(previousLogger);
  }
});

test('models.connectFreeOpenCode is idempotent, falls back on transient catalog error, ranks lowest in automatic default, and upgrades cleanly to API key', async () => {
  const store = memoryStore();
  const protectedValues = new Map<string, string>();
  let catalogBehavior: 'live' | 'transient-error' | 'runtime-missing' | 'runtime-cancelled' | 'runtime-verify-failed' =
    'live';
  let catalogCalls = 0;

  const fakeOpenCodeRuntime: Runtime = {
    tools: true,
    async catalog() {
      catalogCalls++;
      if (catalogBehavior === 'runtime-missing') throw new HostError('MODEL_RUNTIME_MISSING');
      if (catalogBehavior === 'runtime-cancelled') throw new HostError('MODEL_RUNTIME_CANCELLED');
      if (catalogBehavior === 'runtime-verify-failed') throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
      if (catalogBehavior === 'transient-error') throw new Error('temporary network hiccup');
      await new Promise((resolve) => setTimeout(resolve, 25));
      return [
        { modelId: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free' },
        { modelId: 'opencode/big-pickle', name: 'Big Pickle' },
      ];
    },
    async run() {
      return { text: 'OK' };
    },
  };
  const fakePiRuntime: Runtime = {
    tools: true,
    async catalog() {
      return [{ modelId: 'gpt-5', name: 'GPT-5' }];
    },
    async run() {
      return { text: 'OK' };
    },
  };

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
      runtimes: { opencode: fakeOpenCodeRuntime, pi: fakePiRuntime },
    },
  );
  const api = async <T = Data>(command: string, input: Data = {}): Promise<T> =>
    (await models.handlers['models.' + command](input)) as T;

  // 1. Propagates MODEL_RUNTIME_* errors cleanly when runtime is missing, cancelled, or fails verification.
  catalogBehavior = 'runtime-missing';
  await assert.rejects(
    api('connectFreeOpenCode'),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_RUNTIME_MISSING',
  );
  catalogBehavior = 'runtime-cancelled';
  await assert.rejects(
    api('connectFreeOpenCode'),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_RUNTIME_CANCELLED',
  );
  catalogBehavior = 'runtime-verify-failed';
  await assert.rejects(
    api('connectFreeOpenCode'),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_RUNTIME_VERIFICATION_FAILED',
  );

  // 2. Concurrent invocations share single-flight promise (catalog called once) and store no secret.
  catalogBehavior = 'live';
  catalogCalls = 0;
  const [first, concurrent] = await Promise.all([
    api<{ id: string; version: number; authMode?: string; hasCredential?: boolean; catalogStatus?: string }>(
      'connectFreeOpenCode',
    ),
    api<{ id: string; version: number; authMode?: string; hasCredential?: boolean; catalogStatus?: string }>(
      'connectFreeOpenCode',
    ),
  ]);
  assert.equal(catalogCalls, 1);
  assert.equal(concurrent.id, first.id);
  assert.equal(first.authMode, 'free');
  assert.equal(first.hasCredential, false);
  assert.equal(first.catalogStatus, 'passed');
  assert.equal(protectedValues.size, 0);
  const catalogLive = await api<{ models: Array<{ connectionId: string; id: string }> }>('list');
  assert.equal(catalogLive.models.filter((item) => item.connectionId === first.id).length, 2);

  // 3. Re-invoking is idempotent, falls back to curated free list on transient catalog failure,
  //    and keeps catalogStatus explicitly unverified.
  catalogBehavior = 'transient-error';
  const second = await api<{ id: string; version: number; catalogStatus?: string }>('connectFreeOpenCode');
  assert.equal(second.id, first.id);
  assert.equal(second.catalogStatus, 'unverified');
  const catalogFallback = await api<{ models: Array<{ connectionId: string; id: string }> }>('list');
  assert.equal(
    catalogFallback.models.filter((item) => item.connectionId === first.id).length,
    OPENCODE_FREE_FALLBACK_MODELS.length,
  );

  // 4. Quota probing is disabled for key-less free connections AND custom baseUrl OpenCode connections.
  assert.equal(supportsConnectionQuota({ kind: 'opencode', presetId: 'opencode', authMode: 'free' }), false);
  assert.equal(
    supportsConnectionQuota({
      kind: 'opencode',
      presetId: 'opencode',
      authMode: 'api-key',
      secretId: 'model-1',
      baseUrl: 'https://gateway.example.com/v1',
    }),
    false,
  );
  assert.equal(
    supportsConnectionQuota({ kind: 'opencode', presetId: 'opencode', authMode: 'api-key', secretId: 'model-1' }),
    true,
  );
  let quotaFetchCalled = false;
  const guardedFetch = (async () => {
    quotaFetchCalled = true;
    return new Response('{}');
  }) as unknown as typeof fetch;
  assert.equal(
    await readExternalConnectionQuota(
      {
        id: 'c1',
        version: 1,
        name: 'Free',
        kind: 'opencode',
        presetId: 'opencode',
        authMode: 'free',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      {},
      guardedFetch,
    ),
    null,
  );
  assert.equal(
    await readExternalConnectionQuota(
      {
        id: 'c2',
        version: 1,
        name: 'Custom GW',
        kind: 'opencode',
        baseUrl: 'https://gateway.example.com/v1',
        secretId: 'sec-1',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      { apiKey: 'sk-third-party' },
      guardedFetch,
    ),
    null,
  );
  assert.equal(quotaFetchCalled, false);

  // 5. Automatic default picks OpenCode Free when it is the only connection,
  //    but immediately prefers another enabled provider once connected.
  const catalogBefore = await api<{ selection?: { connectionId: string } }>('list');
  assert.equal(catalogBefore.selection?.connectionId, first.id);

  const piConn = await api<{ id: string }>('saveConnection', {
    kind: 'pi',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test-pi',
    configuredModels: true,
    models: [{ modelId: 'gpt-5', name: 'GPT-5' }],
  });
  const catalogAfter = await api<{ selection?: { connectionId: string } }>('list');
  assert.equal(catalogAfter.selection?.connectionId, piConn.id);

  // 6. Adding an API key upgrades authMode from free -> api-key; clearing credentials reverts to free.
  const upgraded = await api<{
    id: string;
    version: number;
    authMode?: string;
    accountLabel?: string;
    hasCredential?: boolean;
  }>('saveConnection', {
    id: first.id,
    expectedVersion: second.version,
    kind: 'opencode',
    name: 'OpenCode · Free',
    apiKey: 'oc-upgraded-key',
  });
  assert.equal(upgraded.authMode, 'api-key');
  assert.equal(upgraded.accountLabel, 'OpenCode API Key');
  assert.equal(upgraded.hasCredential, true);

  const reverted = await api<{
    id: string;
    version: number;
    authMode?: string;
    accountLabel?: string;
    hasCredential?: boolean;
  }>('saveConnection', {
    id: upgraded.id,
    expectedVersion: upgraded.version,
    kind: 'opencode',
    name: 'OpenCode · Free',
    clearCredentials: true,
  });
  assert.equal(reverted.authMode, 'free');
  assert.equal(reverted.accountLabel, 'OpenCode Zen (Free)');
  assert.equal(reverted.hasCredential, false);

  // 7. Configuring a custom baseUrl on a free OpenCode connection clears authMode & free accountLabel.
  const customEndpoint = await api<{
    id: string;
    version: number;
    authMode?: string;
    accountLabel?: string;
    baseUrl?: string;
  }>('saveConnection', {
    id: reverted.id,
    expectedVersion: reverted.version,
    kind: 'opencode',
    name: 'OpenCode · Local Gateway',
    baseUrl: 'http://127.0.0.1:4000/v1',
  });
  assert.equal(customEndpoint.authMode, undefined);
  assert.equal(customEndpoint.accountLabel, undefined);
  assert.equal(customEndpoint.baseUrl, 'http://127.0.0.1:4000/v1');
});

test('warm ACP pool isolates AsyncLocalStorage runId across consecutive turns and post-turn exits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-log-iso-'));
  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const prevLogger = getGlobalDiagnosticsLogger();
  const logger = new DiagnosticsLogger({ level: 'debug' });
  setGlobalDiagnosticsLogger(logger);

  t.after(async () => {
    setGlobalDiagnosticsLogger(prevLogger);
    pool.close();
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  });

  const fakeAcp = join(dir, 'fake-warm-acp.mjs');
  await writeFile(
    fakeAcp,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let turn = 0;
let pendingPromptId = null;

lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (!frame.method) {
    if (frame.id === 'elicit-turn-2' && pendingPromptId != null) {
      const id = pendingPromptId;
      pendingPromptId = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'warm-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: \`reply-\${turn}\` } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      setTimeout(() => process.exit(7), 60);
    }
    return;
  }
  if (frame.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
  }
  if (frame.method === 'session/new') {
    return send({
      jsonrpc: '2.0',
      id: frame.id,
      result: { sessionId: 'warm-sess-1', configOptions: [{ id: 'model', currentValue: 'test-model' }] },
    });
  }
  if (frame.method === 'session/prompt') {
    turn += 1;
    process.stderr.write(\`error: stderr-marker-turn-\${turn}\\n\`);
    if (turn === 2) {
      // Trigger an inbound elicitation request from the pooled child to verify request callbacks use Turn 2 runId.
      pendingPromptId = frame.id;
      return send({
        jsonrpc: '2.0',
        id: 'elicit-turn-2',
        method: 'elicitation/create',
        params: {
          sessionId: 'warm-sess-1',
          message: 'Confirm step',
          requestedSchema: { type: 'object' },
        },
      });
    }
    // Allow the parent to drain stderr on Linux before stdout closes Turn 1's log context.
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'warm-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { text: \`reply-\${turn}\` } },
        },
      });
      send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
    }, 25);
  }
});
`,
    { mode: 0o755 },
  );

  const inboundLog = createLogger('tools:test');
  const connection: Connection = {
    id: '33333333-3333-4333-8333-333333333333',
    version: 1,
    name: 'Warm Test',
    kind: 'opencode',
    enabled: true,
    identityEpoch: 1,
    executable: fakeAcp,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };

  const makeTurnInput = (text: string, handle?: string): RuntimeInput => ({
    connection,
    modelId: 'test-model',
    messages: [{ role: 'user', content: text }],
    tools: [],
    credentials: {},
    handle,
    sessionMode: handle ? 'resume_owned' : 'new_owned',
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    ask: async () => {
      inboundLog.info('inbound-ask-marker');
      return { allow: true };
    },
    callTool: async () => ({}),
  });

  const profile = {
    profileId: 'warm-iso-test',
    poolable: true,
    prepareSpawn: async () => ({
      command: fakeAcp,
      args: [],
      cwd: dir,
      env: process.env,
    }),
  };

  const turn1 = await withLogContext({ runId: 'run-warm-1' }, () =>
    executeAcpTurn(processes, makeTurnInput('first'), profile, pool),
  );
  assert.equal(turn1.text, 'reply-1');
  assert.equal(pool.size, 1);

  const turn2 = await withLogContext({ runId: 'run-warm-2' }, () =>
    executeAcpTurn(processes, makeTurnInput('second', turn1.handle), profile, pool),
  );
  assert.equal(turn2.text, 'reply-2');

  // Wait for the pooled child's delayed abnormal exit (code 7) after Turn 2 completed.
  await new Promise((resolve) => setTimeout(resolve, 140));

  const run1Logs = logger.queryRunLogs('run-warm-1').records;
  const run2Logs = logger.queryRunLogs('run-warm-2').records;

  assert.equal(
    run1Logs.some((r) => r.msg.includes('stderr-marker-turn-1')),
    true,
    'Turn 1 stderr should belong to run-warm-1',
  );
  assert.equal(
    run1Logs.some((r) => r.msg.includes('stderr-marker-turn-2') || r.msg.includes('inbound-ask-marker')),
    false,
    'Turn 2 stderr and inbound requests must never leak into run-warm-1',
  );
  assert.equal(
    run2Logs.some((r) => r.msg.includes('stderr-marker-turn-2')),
    true,
    'Turn 2 stderr should belong to run-warm-2',
  );
  assert.equal(
    run2Logs.some((r) => r.msg.includes('inbound-ask-marker')),
    true,
    'Turn 2 inbound permission request should run under run-warm-2',
  );
  assert.equal(
    run1Logs.some((r) => r.ctx?.errRef === 'model/EXIT_7') || run2Logs.some((r) => r.ctx?.errRef === 'model/EXIT_7'),
    false,
    'Post-turn pooled child abnormal exit must not be attributed to an already-finished run',
  );
  const allProcessLogs = logger.tail({ scope: 'models:process' }).records;
  assert.equal(
    allProcessLogs.some((r) => r.ctx?.errRef === 'model/EXIT_7' && !r.ctx?.runId),
    true,
    'Post-turn pooled child abnormal exit should still be logged without a stale runId',
  );
});
