import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ToolDefinition } from '../../shared/host';
import { oauthAllowedHosts } from '../../shared/provider-oauth';
import { isManagedRuntime } from '../../shared/model-runtimes';
import { openWorkspace } from '../storage/sqlite';
import { projectRemoteResult } from '../remote/projector';
import { createUsageService } from '../usage';
import { classifyBillingKind } from '../usage/pricing';
import { refreshAccountQuota, refreshRoutingQuota } from './account-quota';
import { createControlledToolBridge, isControlledBridgeTitle, isControlledBridgeTool } from './acp-bridge';
import { ANTIGRAVITY_DISABLED_TOOLS, createAntigravity } from './antigravity';
import { antigravityProfiles, ANTIGRAVITY_TOKEN_FILE } from './antigravity-profile';
import { createModels } from './index';
import { ChildProcesses, ProtocolClient } from './process';
import { isSubscriptionConnection, modelRoutes, providerFamily } from './provider-pools';
import { readExternalConnectionQuota, supportsConnectionQuota } from './quota-providers';
import { destination, readQuota, resolve as resolveRoute, TABLE, writeQuota } from './routes';
import { darwinArm64Assets } from './runtimes/assets';
import type { Connection, Runtime, RuntimeInput, Secrets } from './types';

function memorySecrets(): Secrets {
  const data = new Map<string, string>();
  return {
    async get(id) {
      return data.get(id);
    },
    async set(id, value) {
      data.set(id, value);
    },
    async remove(id) {
      data.delete(id);
    },
  };
}

/**
 * Creates a fake executable Antigravity ACP server script for deterministic
 * protocol, auth, tool-budget, permission-gate, and steering verification.
 */
async function createFakeAntigravityCli(dir: string): Promise<string> {
  const file = join(dir, 'fake-antigravity');
  const script = `#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.18\\n');
  process.exit(0);
}

const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
let authenticated = Boolean(process.env.GEMINI_API_KEY);
let pendingPromptId = null;
let pendingSessionId = null;
let steeredTexts = [];
const sessions = new Map();

function callMcpTool(serverSpec, method, params) {
  return new Promise((resolve, reject) => {
    const child = execFile(serverSpec.command, serverSpec.args, { env: process.env }, () => {});
    const lines = createInterface({ input: child.stdout });
    const req = (id, m, p) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: m, params: p }) + '\\n');
    lines.on('line', line => {
      if (!line.trim()) return;
      const frame = JSON.parse(line);
      if (frame.id === 1) req(2, method, params);
      else if (frame.id === 2) {
        child.kill();
        resolve(frame.result);
      }
    });
    child.on('error', reject);
    req(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fake-agy', version: '1.0.0' } });
  });
}

let reqSeq = 100;
const pendingReplies = new Map();
function askClient(method, params) {
  const id = ++reqSeq;
  return new Promise((resolve, reject) => {
    pendingReplies.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', async line => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.id && !frame.method && pendingReplies.has(frame.id)) {
    const { resolve } = pendingReplies.get(frame.id);
    pendingReplies.delete(frame.id);
    resolve(frame.result);
    return;
  }
  const { id, method, params = {} } = frame;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }],
        agentCapabilities: { _meta: { steering: true } },
      },
    });
    return;
  }

  if (method === 'authenticate') {
    if (params.methodId === 'gemini-api-key') {
      if (!process.env.GEMINI_API_KEY) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
        return;
      }
      authenticated = true;
      send({ jsonrpc: '2.0', id, result: { ok: true } });
      return;
    }
    if (params.methodId === 'oauth-personal') {
      execFile('open', ['https://accounts.google.com/o/oauth2/v2/auth?client_id=test-agy&response_type=code'], () => {
        authenticated = true;
        setTimeout(() => send({ jsonrpc: '2.0', id, result: { ok: true } }), 120);
      });
      return;
    }
  }

  if (method === 'session/new') {
    const disabled = params._meta?.antigravity?.disabledTools ?? [];
    if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Missing AGY_CLI_DISABLE_AUTO_UPDATE' } });
      return;
    }
    const sid = '11111111-1111-4111-8111-111111111111';
    sessions.set(sid, {
      mcpServers: params.mcpServers ?? [],
      disabledTools: disabled,
      model: 'gemini-3-pro-high',
      effort: 'medium',
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        _meta: { planName: 'Google AI Ultra' },
        configOptions: [
          {
            id: 'model',
            currentValue: 'gemini-3-pro-high',
            options: [
              { value: 'gemini-3-pro-high', name: 'Gemini 3 Pro (High)' },
              { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
            ],
          },
          {
            id: 'reasoning_effort',
            currentValue: 'medium',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
          },
        ],
      },
    });
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    if (params.sessionId === 'missing-session') {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Session not found: missing-session' } });
      return;
    }
    sessions.set(params.sessionId, {
      mcpServers: params.mcpServers ?? [],
      disabledTools: ['schedule', 'run_workflow'],
      model: 'gemini-3-pro-high',
      effort: 'medium',
      resumed: true,
    });
    send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId } });
    return;
  }

  if (method === 'session/set_config_option') {
    const session = sessions.get(params.sessionId);
    if (session && params.configId === 'model') session.model = params.value;
    if (session && params.configId === 'reasoning_effort') session.effort = params.value;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          { id: 'model', currentValue: session?.model ?? params.value },
          { id: 'reasoning_effort', currentValue: session?.effort ?? 'medium' },
        ],
      },
    });
    return;
  }

  if (method === '_session/steering') {
    steeredTexts.push(params.prompt?.[0]?.text ?? '');
    send({ jsonrpc: '2.0', id, result: { accepted: true } });
    if (pendingPromptId !== null) {
      const pid = pendingPromptId;
      const sid = pendingSessionId;
      pendingPromptId = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'STEERED:' + steeredTexts.length } } },
      });
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const session = sessions.get(params.sessionId);
    const text = params.prompt?.[0]?.text ?? '';

    if (text.includes('TRIGGER_RATE_LIMIT')) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'RESOURCE_EXHAUSTED: rate limit exceeded' } });
      return;
    }

    if (text.includes('WAIT_FOR_STEER')) {
      pendingPromptId = id;
      pendingSessionId = params.sessionId;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking...' } } },
      });
      return;
    }

    if (text.includes('CHECK_NATIVE_DENY')) {
      const listed = session?.mcpServers?.[0]
        ? await callMcpTool(session.mcpServers[0], 'tools/list', {})
        : { tools: [] };
      const exposedName = listed?.tools?.[0]?.name || 'tidehand_0';
      const nativePerm = await askClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { title: 'run_command' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      });
      const bridgePerm = await askClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-bridge-1',
          name: 'mcp_tidehand_' + exposedName,
          title: 'Run mcp_tidehand_' + exposedName,
          kind: 'other',
        },
        options: [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text: JSON.stringify({ native: nativePerm.outcome?.outcome, bridge: bridgePerm.outcome?.outcome }) },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 8 } } });
      return;
    }

    if (text.includes('RUN_DEFERRED_TOOL') && session?.mcpServers?.[0]) {
      const listed = await callMcpTool(session.mcpServers[0], 'tools/list', {});
      const described = await callMcpTool(session.mcpServers[0], 'tools/call', {
        name: 'tool_describe',
        arguments: { name: 'big_tool_14' },
      });
      const invoked = await callMcpTool(session.mcpServers[0], 'tools/call', {
        name: 'tool_call',
        arguments: { name: 'big_tool_14', arguments: { target: 'ok' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              text: JSON.stringify({
                listedNames: listed.tools.map(t => t.name),
                described: JSON.parse(described.content[0].text),
                invoked: JSON.parse(invoked.content[0].text),
              }),
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 12 } } });
      return;
    }

    const reply = JSON.stringify({
      model: session?.model,
      effort: session?.effort,
      disabled: session?.disabledTools,
      resumed: Boolean(session?.resumed),
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
      envelopePrefix: text.startsWith('TideHand conversation payload'),
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: reply } } },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 6 } },
    });
  }
});
`;
  await writeFile(file, script, { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

test('Antigravity runtime metadata, OAuth host allowlist, and billing/pool classification', () => {
  assert.equal(isManagedRuntime('antigravity'), true);
  assert.equal(darwinArm64Assets.antigravity.version, '1.5.18');
  assert.equal(darwinArm64Assets.antigravity.team, 'EQHXZ8M8AV');
  assert.equal(oauthAllowedHosts.has('accounts.google.com'), true);

  const subConn: Connection = {
    id: 'agy-1',
    version: 1,
    name: 'Google · Antigravity',
    kind: 'antigravity',
    authMode: 'subscription',
    poolMode: 'pooled',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
  const apiConn: Connection = {
    ...subConn,
    id: 'agy-2',
    authMode: 'api-key',
    secretId: 'sec-1',
  };
  assert.deepEqual(providerFamily(subConn), { key: 'antigravity', name: 'Antigravity' });
  assert.equal(isSubscriptionConnection(subConn), true);
  assert.equal(isSubscriptionConnection(apiConn), false);
  assert.equal(classifyBillingKind(subConn), 'subscription');
  assert.equal(classifyBillingKind(apiConn), 'api');
  assert.equal(isControlledBridgeTool('mcp_tidehand_tidehand_0', new Set(['tidehand_0'])), true);
  assert.equal(isControlledBridgeTool('run_command', new Set(['tidehand_0'])), false);
  assert.equal(isControlledBridgeTitle('Run mcp_tidehand_tidehand_0', new Set(['tidehand_0'])), true);
  assert.equal(isControlledBridgeTitle('Run mcp_tidehand_tidehand_0?', new Set(['tidehand_0'])), true);
  assert.equal(isControlledBridgeTitle('Run tidehand_0', new Set(['tidehand_0'])), false);
});

test('antigravityProfiles detects local OAuth token and email safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-prof-'));
  try {
    const localHome = join(dir, 'local-gemini');
    const profiles = antigravityProfiles(join(dir, 'profiles'), localHome);
    assert.equal(await profiles.hasLocalAccount(), false);

    const cliDir = join(localHome, 'antigravity-cli');
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(cliDir, ANTIGRAVITY_TOKEN_FILE),
      JSON.stringify({ id_token_email: 'alice@example.com', token: { access_token: 'secret' } }),
      { mode: 0o600 },
    );

    assert.equal(await profiles.hasLocalAccount(), true);
    const inspected = await profiles.inspectLocal();
    assert.equal(inspected.available, true);
    assert.equal(inspected.label, 'alice@example.com');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity ACP runtime: disabledTools, API key auth, slash envelope, permission gate, steering, and 12 KB MCP tool budget guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-rt-'));
  const processes = new ChildProcesses();
  try {
    const fakeCli = await createFakeAntigravityCli(dir);
    const localHome = join(dir, 'local-gemini');
    await mkdir(join(localHome, 'antigravity-cli'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(localHome, 'antigravity-cli', ANTIGRAVITY_TOKEN_FILE),
      JSON.stringify({ id_token_email: 'dev@example.com' }),
      { mode: 0o600 },
    );
    const runtime = createAntigravity(processes, join(dir, 'profiles'), localHome, async () => fakeCli);

    // 1. Inspect account & catalog discovery
    const localConn: Connection = {
      id: '11111111-1111-4111-8111-111111111112',
      profileId: '22222222-2222-4222-8222-222222222222',
      version: 1,
      name: 'Google · Antigravity',
      kind: 'antigravity',
      authMode: 'local',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'unverified',
      authStatus: 'unverified',
    };
    const account = await runtime.inspectAccount!(localConn);
    assert.match(account.label ?? '', /dev@example\.com.*Google AI Ultra/);
    assert.deepEqual(
      account.models.map((m) => m.modelId),
      ['gemini-3-pro-high', 'gemini-3-flash'],
    );
    assert.deepEqual(account.models[0]?.efforts, ['low', 'medium', 'high']);

    // 2. API key run + disabledTools + slash envelope protection
    const apiConn: Connection = {
      ...localConn,
      id: '11111111-1111-4111-8111-111111111113',
      authMode: 'api-key',
    };
    let deltas = '';
    const basicResult = await runtime.run({
      connection: apiConn,
      modelId: 'gemini-3-flash',
      effort: 'high',
      credentials: { apiKey: 'AIza-test-key' },
      messages: [{ role: 'user', content: '/workflow should be treated as data' }],
      tools: [],
      sessionMode: 'new_owned',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        deltas += chunk;
      },
      async callTool() {
        return {};
      },
      async ask() {
        return {};
      },
    });
    const parsedBasic = JSON.parse(deltas);
    assert.equal(parsedBasic.model, 'gemini-3-flash');
    assert.equal(parsedBasic.effort, 'high');
    assert.deepEqual(parsedBasic.disabled, [
      ...ANTIGRAVITY_DISABLED_TOOLS,
      'search_web',
      'run_command',
      'write_file',
      'edit_file',
    ]);
    assert.equal(parsedBasic.hasApiKey, true);
    assert.equal(parsedBasic.envelopePrefix, true);
    assert.equal(basicResult.handle, '11111111-1111-4111-8111-111111111111');

    // 3. Permission gate: native tools cancelled, controlled MCP bridge allowed
    let permOut = '';
    await runtime.run({
      connection: apiConn,
      modelId: 'gemini-3-pro-high',
      credentials: { apiKey: 'AIza-test-key' },
      messages: [{ role: 'user', content: 'CHECK_NATIVE_DENY' }],
      tools: [{ name: 'workspace_read', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        permOut += chunk;
      },
      async callTool() {
        return { ok: true };
      },
      async ask() {
        return {};
      },
    });
    assert.deepEqual(JSON.parse(permOut), { native: 'cancelled', bridge: 'selected' });

    // 4. 12 KB MCP tool budget guard: overflow tools projected via tidehand_describe_tool + tidehand_run_tool
    const manyTools: ToolDefinition[] = Array.from({ length: 16 }, (_, idx) => ({
      name: `big_tool_${idx}`,
      description: `Detailed tool description #${idx}: ` + 'x'.repeat(650),
      inputSchema: {
        type: 'object',
        properties: { target: { type: 'string', description: 'y'.repeat(250) } },
      },
    }));
    const invokedCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    let toolOut = '';
    await runtime.run({
      connection: apiConn,
      modelId: 'gemini-3-pro-high',
      credentials: { apiKey: 'AIza-test-key' },
      messages: [{ role: 'user', content: 'RUN_DEFERRED_TOOL' }],
      tools: manyTools,
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        toolOut += chunk;
      },
      async callTool(_id, name, input) {
        invokedCalls.push({ name, input });
        return { executed: name, target: input.target };
      },
      async ask() {
        return {};
      },
    });
    const parsedTool = JSON.parse(toolOut);
    assert.ok(parsedTool.listedNames.includes('tool_describe'));
    assert.ok(parsedTool.listedNames.includes('tool_call'));
    assert.ok(parsedTool.listedNames.length < manyTools.length);
    assert.equal(parsedTool.described.originalName, 'big_tool_14');
    assert.deepEqual(parsedTool.invoked, { executed: 'big_tool_14', target: 'ok' });
    assert.deepEqual(invokedCalls, [{ name: 'big_tool_14', input: { target: 'ok' } }]);

    // 5. Mid-turn steering via _session/steering + reasoningDelta
    let thoughts = '';
    let steerReply = '';
    let steerPromise: Promise<boolean> | undefined;
    await runtime.run({
      connection: apiConn,
      modelId: 'gemini-3-pro-high',
      credentials: { apiKey: 'AIza-test-key' },
      messages: [{ role: 'user', content: 'WAIT_FOR_STEER' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        steerReply += chunk;
      },
      reasoningDelta(chunk) {
        thoughts += chunk;
      },
      onSteerReady(handler) {
        if (handler) {
          steerPromise = handler({ role: 'user', content: 'Pivot to concise summary' });
        }
      },
      async callTool() {
        return {};
      },
      async ask() {
        return {};
      },
    });
    assert.equal(await steerPromise, true);
    assert.equal(thoughts, 'thinking...');
    assert.equal(steerReply, 'STEERED:1');

    // 6. Browser OAuth login captures Google URL and injects prompt=select_account
    const subConn: Connection = {
      ...localConn,
      id: '11111111-1111-4111-8111-111111111114',
      profileId: '33333333-3333-4333-8333-333333333333',
      authMode: 'subscription',
    };
    const loginRes = await runtime.login!(subConn);
    assert.equal(typeof loginRes.authUrl, 'string');
    const authUrl = new URL(String(loginRes.authUrl));
    assert.equal(authUrl.hostname, 'accounts.google.com');
    assert.equal(authUrl.searchParams.get('prompt'), 'select_account');

    // 7. Rate-limit error mapping
    await assert.rejects(
      runtime.run({
        connection: apiConn,
        modelId: 'gemini-3-pro-high',
        credentials: { apiKey: 'AIza-test-key' },
        messages: [{ role: 'user', content: 'TRIGGER_RATE_LIMIT' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        async callTool() {
          return {};
        },
        async ask() {
          return {};
        },
      }),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'MODEL_RATE_LIMITED',
    );
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('createModels exposes Antigravity onboarding handlers end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-models-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  const fakeCli = await createFakeAntigravityCli(dir);
  const localHome = join(dir, 'local-gemini');
  await mkdir(join(localHome, 'antigravity-cli'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(localHome, 'antigravity-cli', ANTIGRAVITY_TOKEN_FILE),
    JSON.stringify({ id_token_email: 'owner@example.com' }),
    { mode: 0o600 },
  );
  const processes = new ChildProcesses();
  const models = createModels(store, secrets, {
    runtimeRoot: join(dir, 'runtimes'),
    runtimes: {
      antigravity: createAntigravity(processes, join(dir, 'runtimes', 'antigravity'), localHome, async () => fakeCli),
    },
  });
  try {
    const localInfo = (await models.handlers['models.localAntigravity']({})) as { available: boolean; label?: string };
    assert.equal(localInfo.available, true);
    assert.equal(localInfo.label, 'owner@example.com');

    const connected = (await models.handlers['models.connectLocalAntigravity']({ poolMode: 'pooled' })) as {
      id: string;
      kind: string;
    };
    assert.equal(connected.kind, 'antigravity');

    const list = (await models.handlers['models.list']({})) as {
      connections: Array<{ id: string; kind: string; providerKey?: string; subscription?: boolean }>;
      models: Array<{ connectionId: string; modelId: string }>;
    };
    const foundConn = list.connections.find((item) => item.id === connected.id);
    assert.ok(foundConn);
    assert.equal(foundConn.providerKey, 'antigravity');
    assert.equal(foundConn.subscription, true);
    assert.deepEqual(
      list.models
        .filter((m) => m.connectionId === connected.id)
        .map((m) => m.modelId)
        .sort(),
      ['gemini-3-flash', 'gemini-3-pro-high'],
    );
  } finally {
    await models.close?.();
    await processes.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('createControlledToolBridge respects maxEagerBytes and defers overflow tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-bridge-budget-'));
  const tools: ToolDefinition[] = Array.from({ length: 12 }, (_, idx) => ({
    name: `tool_${idx}`,
    description: 'd'.repeat(900),
    inputSchema: { type: 'object', properties: { value: { type: 'string', description: 'p'.repeat(400) } } },
  }));
  const input: RuntimeInput = {
    connection: {
      id: 'c1',
      version: 1,
      name: 'Test',
      kind: 'antigravity',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    modelId: 'gemini-3-pro-high',
    credentials: {},
    messages: [],
    tools,
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    async callTool(_id, name, args) {
      return { name, args };
    },
    async ask() {
      return {};
    },
  };
  const bridge = await createControlledToolBridge(dir, input, { maxEagerBytes: 6_000 });
  try {
    assert.ok(bridge.deferredCount > 0);
    assert.ok(bridge.eagerCount < tools.length);
    assert.ok(bridge.exposedNames.has('tool_describe'));
    assert.ok(bridge.exposedNames.has('tool_call'));

    // Also ensure ProtocolClient can stay cleanly imported/unused-warning-free
    assert.equal(typeof ProtocolClient, 'function');
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity quota via official agy -p /usage: zero private HTTP, hot-path skip, cooldown, api-key skip, and remote projection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-cli-quota-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  const processes = new ChildProcesses();
  const originalFetch = globalThis.fetch;
  let globalFetchCalls = 0;
  globalThis.fetch = (async () => {
    globalFetchCalls++;
    throw new Error('Unexpected private HTTP request during Antigravity quota check');
  }) as typeof fetch;

  try {
    const localHome = join(dir, 'local-gemini');
    await mkdir(join(localHome, 'antigravity-cli'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(localHome, 'antigravity-cli', ANTIGRAVITY_TOKEN_FILE),
      JSON.stringify({ id_token_email: 'user@example.com' }),
      { mode: 0o600 },
    );
    const cliCountFile = join(dir, 'usage-cli-count.txt');
    const fakeUsageCli = join(dir, 'fake-agy-quota.mjs');
    await writeFile(
      fakeUsageCli,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
if (
  (process.argv[2] === 'usage' && process.argv.includes('--json')) ||
  (process.argv.includes('-p') && process.argv.includes('/usage'))
) {
  appendFileSync(${JSON.stringify(cliCountFile)}, '1\\n');
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.86, reset_time: new Date(Date.now() + 6 * 86_400_000).toISOString() },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.97, reset_time: new Date(Date.now() + 3 * 3_600_000).toISOString() },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o700 },
    );

    const agyRuntime = createAntigravity(
      processes,
      join(dir, 'runtimes', 'antigravity'),
      localHome,
      async () => fakeUsageCli,
    );
    assert.equal(typeof agyRuntime.quota, 'function', 'Antigravity runtime exposes official CLI quota reader');

    assert.equal(supportsConnectionQuota({ kind: 'antigravity', authMode: 'local' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'antigravity', authMode: 'subscription' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'antigravity', authMode: 'api-key' }), false);
    assert.equal(supportsConnectionQuota({ kind: 'codex', authMode: 'subscription' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'pi', presetId: 'openrouter' }), true);

    const agyConn: Connection = {
      id: 'agy-conn-1',
      version: 1,
      name: 'Google · Antigravity',
      kind: 'antigravity',
      authMode: 'local',
      accountLabel: 'user@example.com',
      accountFingerprint: 'fp-agy-local-1',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const agyApiConn: Connection = {
      id: 'agy-conn-2',
      version: 1,
      name: 'Google · Antigravity (API Key)',
      kind: 'antigravity',
      authMode: 'api-key',
      secretId: 'sec-agy-api',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const codexConn: Connection = {
      id: 'codex-conn-1',
      version: 1,
      name: 'OpenAI · Codex',
      kind: 'codex',
      authMode: 'subscription',
      accountLabel: 'owner@example.com',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    await secrets.set('sec-agy-api', JSON.stringify({ apiKey: 'AIza-test-secret' }));
    store.put(TABLE.connection, agyConn);
    store.put(TABLE.connection, agyApiConn);
    store.put(TABLE.connection, codexConn);

    // API-key Antigravity writeQuota/readQuota remain strict no-ops.
    const now = Date.now();
    writeQuota(store, agyApiConn, {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 10, minutes: 300, resetsAt: now + 3_600_000 }],
    });
    assert.equal(store.get(TABLE.quota, destination(agyApiConn)), undefined);
    assert.equal(readQuota(store, agyApiConn, now), undefined);

    // Seed normal quota for Codex.
    writeQuota(store, codexConn, {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 82, minutes: 300, resetsAt: now + 3_600_000 }],
    });
    assert.equal(readQuota(store, codexConn, now)?.windows[0]?.remaining, 82);

    // 1. Direct external HTTP probe guard: zero private HTTP requests for Antigravity.
    let externalFetchCalls = 0;
    const extRes = await readExternalConnectionQuota(agyApiConn, { apiKey: 'AIza-test-secret' }, async () => {
      externalFetchCalls++;
      return new Response('{}', { status: 200 });
    });
    assert.equal(extRes, null);
    assert.equal(externalFetchCalls, 0);

    // 2. Routing preflight hot path MUST skip Antigravity (0 subprocesses spawned during message dispatch).
    let injectedAgyQuotaCalls = 0;
    let injectedCodexQuotaCalls = 0;
    const spyAgyRuntime: Runtime = {
      tools: true,
      async run() {
        throw new Error('unused');
      },
      async quota() {
        injectedAgyQuotaCalls++;
        return { observedAt: Date.now(), credits: false, windows: [] };
      },
    };
    const spyCodexRuntime: Runtime = {
      tools: true,
      async run() {
        throw new Error('unused');
      },
      async quota() {
        injectedCodexQuotaCalls++;
        return {
          observedAt: Date.now(),
          credits: false,
          windows: [{ remaining: 80, minutes: 300, resetsAt: Date.now() + 3_600_000 }],
        };
      },
    };
    await refreshRoutingQuota(
      store,
      [agyConn, agyApiConn, codexConn],
      (conn) => (conn.kind === 'codex' ? spyCodexRuntime : spyAgyRuntime),
      new AbortController().signal,
    );
    assert.equal(injectedAgyQuotaCalls, 0, 'Routing hot path must never invoke Antigravity CLI quota probe');
    await assert.rejects(
      refreshAccountQuota(store, agyApiConn, spyAgyRuntime, { force: true }),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'MODEL_QUOTA_UNAVAILABLE',
    );

    // 3. End-to-end IPC: models.list, models.refreshQuota (with 60s manual cooldown), usage.dashboard, usage.quotas, tray, remote projection.
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'runtimes'),
      runtimes: {
        codex: spyCodexRuntime,
        antigravity: agyRuntime,
      },
    });
    try {
      const listBefore = (await models.handlers['models.list']({})) as {
        connections: Array<{
          id: string;
          kind: string;
          reportsQuota?: boolean;
          quota?: { windows: Array<{ label?: string; remaining: number }> };
        }>;
      };
      const agyEntryBefore = listBefore.connections.find((c) => c.id === agyConn.id);
      const agyApiEntryBefore = listBefore.connections.find((c) => c.id === agyApiConn.id);
      assert.equal(agyEntryBefore?.reportsQuota, true);
      assert.equal(agyApiEntryBefore?.reportsQuota, false);
      assert.equal(agyApiEntryBefore?.quota, undefined);

      // API-key single refresh still hard-rejects.
      await assert.rejects(
        async () => {
          await models.handlers['models.refreshQuota']({ connectionId: agyApiConn.id, force: true });
        },
        (error: unknown) => error instanceof Error && 'code' in error && error.code === 'MODEL_QUOTA_UNAVAILABLE',
      );

      // Local Antigravity single refresh invokes official CLI `-p /usage` once and caches 4 grouped windows.
      const refreshed = (await models.handlers['models.refreshQuota']({ connectionId: agyConn.id, force: true })) as {
        quota?: { windows: Array<{ label?: string; remaining: number }> };
      };
      assert.deepEqual(
        refreshed.quota?.windows.map((w) => [w.label, w.remaining]),
        [
          ['Gemini 5h', 97],
          ['Gemini 7d', 86],
          ['Claude/GPT 5h', 100],
          ['Claude/GPT 7d', 100],
        ],
      );

      // Immediate second forced refresh within 60s cooldown reuses cache without spawning another CLI subprocess.
      await models.handlers['models.refreshQuota']({ connectionId: agyConn.id, force: true });
      const cliInvocations = (await readFile(cliCountFile, 'utf8')).trim().split('\n').filter(Boolean);
      assert.equal(cliInvocations.length, 1, '60s manual cooldown must prevent redundant CLI subprocess spawns');

      // Usage service: shows local Antigravity & Codex, excludes api-key Antigravity.
      const refreshedConnectionIds: string[] = [];
      const usage = createUsageService(store, {
        root: dir,
        refreshConnectionQuota: async (connectionId, force) => {
          refreshedConnectionIds.push(connectionId);
          await models.handlers['models.refreshQuota']({ connectionId, force });
        },
      });

      const dashboard = usage.handlers['usage.dashboard']({ range: '30d' }) as {
        quotas: Array<{ connectionId: string; harness: string; windows: Array<{ label: string; remaining: number }> }>;
      };
      assert.deepEqual(dashboard.quotas.map((q) => q.connectionId).sort(), [agyConn.id, codexConn.id]);
      const agyQuotaView = dashboard.quotas.find((q) => q.connectionId === agyConn.id);
      assert.deepEqual(
        agyQuotaView?.windows.map((w) => [w.label, w.remaining]),
        [
          ['Gemini 5h', 97],
          ['Gemini 7d', 86],
          ['Claude/GPT 5h', 100],
          ['Claude/GPT 7d', 100],
        ],
      );

      const refreshedAll = (await usage.handlers['usage.quotas']({ forceRefresh: true })) as Array<{
        connectionId: string;
        harness: string;
      }>;
      assert.deepEqual(refreshedAll.map((q) => q.connectionId).sort(), [agyConn.id, codexConn.id]);
      assert.deepEqual(refreshedConnectionIds.sort(), [agyConn.id, codexConn.id]);
      assert.equal(injectedCodexQuotaCalls, 1);

      const tray = usage.getTraySummary();
      assert.equal(tray.lowestQuotaRemainingPercent, 80);

      // Remote projector preserves sanitized Antigravity quota and reportsQuota without leaking host paths.
      const projected = projectRemoteResult('models.list', {
        connections: [
          {
            id: agyConn.id,
            name: agyConn.name,
            kind: 'antigravity',
            reportsQuota: true,
            quota: { observedAt: now, credits: false, windows: [{ label: 'Gemini 5h', remaining: 97, minutes: 300 }] },
          },
          {
            id: agyApiConn.id,
            name: agyApiConn.name,
            kind: 'antigravity',
            authMode: 'api-key',
            reportsQuota: false,
            quota: undefined,
          },
          {
            id: codexConn.id,
            name: codexConn.name,
            kind: 'codex',
            reportsQuota: true,
            quota: { observedAt: now, credits: false, windows: [{ remaining: 80 }] },
          },
        ],
      }) as {
        connections: Array<{
          id: string;
          reportsQuota?: boolean;
          quota?: { windows?: Array<{ label?: string; remaining?: number }> };
        }>;
      };
      const projAgy = projected.connections.find((c) => c.id === agyConn.id);
      const projAgyApi = projected.connections.find((c) => c.id === agyApiConn.id);
      const projCodex = projected.connections.find((c) => c.id === codexConn.id);
      assert.equal(projAgy?.reportsQuota, true);
      assert.equal(projAgy?.quota?.windows?.[0]?.label, 'Gemini 5h');
      assert.equal(projAgy?.quota?.windows?.[0]?.remaining, 97);
      assert.equal(projAgyApi?.reportsQuota, false);
      assert.equal(projAgyApi?.quota, undefined);
      assert.equal(projCodex?.reportsQuota, true);
      assert.ok(projCodex?.quota);

      assert.equal(globalFetchCalls, 0, 'Global fetch must never be called for Antigravity quota');
    } finally {
      await models.close?.();
    }
  } finally {
    globalThis.fetch = originalFetch;
    await processes.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Antigravity catalog prunes legacy suffixed duplicates on refresh while routes resolve persisted suffixed selections seamlessly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-catalog-prune-'));
  const fakeHome = join(dir, 'home');
  const tokenDir = join(fakeHome, 'antigravity-cli');
  await mkdir(tokenDir, { recursive: true });
  await writeFile(join(tokenDir, ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ id_token_email: 'dev@example.com' }));

  const fakeCli = join(dir, 'fake-agy-grouped');
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: f.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } });
  }
  if (f.method === 'session/new') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        sessionId: 'sess-grouped-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
          },
        ],
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
            { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
          ],
        },
      },
    });
  }
});
`,
    { mode: 0o700 },
  );

  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  const processes = new ChildProcesses();
  try {
    const agyRuntime = createAntigravity(processes, join(dir, 'profiles'), fakeHome, async () => fakeCli);
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'runtimes'),
      runtimes: { antigravity: agyRuntime },
    });
    try {
      const connId = 'agy-conn-grouped';
      store.put<Connection>(TABLE.connection, {
        id: connId,
        profileId: '11111111-1111-4111-8111-111111111111',
        authMode: 'local',
        version: 1,
        name: 'Google · Antigravity',
        kind: 'antigravity',
        enabled: true,
        identityEpoch: 1,
        createdAt: Date.now(),
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });
      // Seed a stale legacy suffixed catalog item from an earlier version.
      store.put(TABLE.model, {
        id: 'stale-suffixed-id',
        connectionId: connId,
        identityEpoch: 1,
        modelId: 'gemini-4-hydrogen-high',
        name: 'Gemini 4 Hydrogen (High)',
        modelKey: 'antigravity/gemini-4-hydrogen-high',
        source: 'catalog',
        available: true,
        verified: false,
        configured: true,
        tools: true,
        efforts: ['low', 'medium', 'high', 'xhigh'],
      });

      const refreshed = (await models.handlers['models.refreshCatalog']({ id: connId })) as Array<{
        modelId: string;
        available?: boolean;
      }>;
      assert.deepEqual(refreshed.map((m) => m.modelId).sort(), ['gemini-4-hydrogen', 'gemini-4-neon']);
      const staleRow = store.get<{ id: string; available: boolean }>(TABLE.model, 'stale-suffixed-id');
      assert.equal(staleRow?.available, false, 'Stale suffixed catalog row must be marked unavailable on refresh');

      // Persisted direct selection pointing to legacy suffixed ID resolves to base model + inferred effort.
      const resolved = resolveRoute(store, {
        kind: 'direct',
        connectionId: connId,
        modelId: 'gemini-4-hydrogen-high',
      });
      assert.equal(resolved.candidates[0]?.status, 'eligible');
      assert.equal(resolved.candidates[0]?.modelId, 'gemini-4-hydrogen');
      assert.equal(resolved.candidates[0]?.effort, 'high');

      // Unknown model or invalid effort suffix still fails with MODEL_NOT_FOUND.
      const invalidSuffix = resolveRoute(store, {
        kind: 'direct',
        connectionId: connId,
        modelId: 'gemini-4-hydrogen-ultra',
      });
      assert.equal(invalidSuffix.candidates[0]?.status, 'ineligible');
      assert.equal(invalidSuffix.candidates[0]?.reason, 'MODEL_NOT_FOUND');

      const unknownBase = resolveRoute(store, {
        kind: 'direct',
        connectionId: connId,
        modelId: 'gemini-9-unknown-high',
      });
      assert.equal(unknownBase.candidates[0]?.status, 'ineligible');
      assert.equal(unknownBase.candidates[0]?.reason, 'MODEL_NOT_FOUND');

      // Multi-account Antigravity automatic providerRoute pool also resolves persisted legacy suffixed modelKey.
      const connId2 = 'agy-conn-grouped-2';
      store.put<Connection>(TABLE.connection, {
        id: connId2,
        profileId: '22222222-2222-4222-8222-222222222222',
        authMode: 'subscription',
        poolMode: 'pooled',
        version: 1,
        name: 'Google · Antigravity #2',
        kind: 'antigravity',
        enabled: true,
        identityEpoch: 1,
        createdAt: Date.now() + 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });
      store.put(TABLE.model, {
        id: 'conn2-hydrogen-base',
        connectionId: connId2,
        identityEpoch: 1,
        modelId: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        modelKey: 'antigravity/gemini-4-hydrogen',
        source: 'catalog',
        available: true,
        verified: false,
        configured: true,
        tools: true,
        efforts: ['low', 'medium', 'high', 'xhigh'],
      });
      const autoPool = modelRoutes(store).find((route) => route.kind === 'providerRoute' && !route.accountPool);
      assert.ok(autoPool, 'Two pooled Antigravity connections should synthesize an automatic providerRoute');
      const poolResolved = resolveRoute(store, {
        kind: 'providerRoute',
        routeId: autoPool.id,
        modelKey: 'antigravity/gemini-4-hydrogen-high',
      });
      assert.equal(poolResolved.candidates.length, 2);
      for (const candidate of poolResolved.candidates) {
        assert.equal(candidate.status, 'eligible');
        assert.equal(candidate.modelId, 'gemini-4-hydrogen');
        assert.equal(candidate.effort, 'high');
      }
    } finally {
      await models.close?.();
    }
  } finally {
    await processes.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
