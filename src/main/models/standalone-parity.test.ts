import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HostError, type Data, type Execution, type ModelSelection, type Run } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createAcpPluginRuntime } from './acp-plugins';
import { inspectCloudAndLocalGuidance } from './cloud-guidance';
import { createClaude } from './claude';
import { createModels } from './index';
import { createOAuthService } from './oauth';
import { createOpenCode } from './opencode';
import { ChildProcesses } from './process';
import { RunError, type Runtime, type Secrets } from './types';

function memorySecrets(): Secrets & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async get(id) {
      return values.get(id);
    },
    async set(id, value) {
      values.set(id, value);
    },
    async remove(id) {
      values.delete(id);
    },
  };
}

function runExecution(
  selection: ModelSelection,
  overrides: Partial<Execution> = {},
): {
  execution: Execution;
  phases: Array<{ phase: string; evidence?: Data }>;
  toolCalls: Array<{ name: string; input: Data }>;
  handoffs: Data[];
} {
  const phases: Array<{ phase: string; evidence?: Data }> = [];
  const toolCalls: Array<{ name: string; input: Data }> = [];
  const handoffs: Data[] = [];
  const run: Run = {
    id: 'run-' + Math.random().toString(16).slice(2),
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
    status: 'preparing',
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
  };
  const execution: Execution = {
    run,
    prepared: {
      messages: [{ role: 'user', content: 'Hello' }],
      selection,
      sessionMode: 'new_ephemeral',
      tools: [],
    },
    signal: new AbortController().signal,
    attempt: () => 'attempt-1',
    phase: (_id, phase, evidence) => {
      phases.push({ phase, evidence });
    },
    delta: () => {},
    async callTool(_a, _c, name, input) {
      toolCalls.push({ name, input });
      return { ok: true, echoed: input };
    },
    async ask(_kind, details) {
      handoffs.push(details);
      return { decision: 'allow' };
    },
    ...overrides,
  };
  return { execution, phases, toolCalls, handoffs };
}

test('Claude Code harness executes controlled MCP tools and denies native tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-claude-test-'));
  const processes = new ChildProcesses();
  try {
    // Fake Claude Agent SDK verifying isolation flags, canUseTool allowlist, and controlled MCP invocation.
    const fakeSdk = join(dir, 'fake-claude-sdk.mjs');
    await writeFile(
      fakeSdk,
      `
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export async function* query({ prompt, options }) {
  if (!Array.isArray(options.settingSources) || options.settingSources.length !== 0) throw new Error('settingSources');
  if (options.strictMcpConfig !== true) throw new Error('strictMcpConfig');
  if (!Array.isArray(options.tools) || options.tools.length !== 0) throw new Error('tools');
  const nativeDecision = await options.canUseTool('Bash');
  if (nativeDecision.behavior !== 'deny') throw new Error('native-allowed');
  const bridgeDecision = await options.canUseTool('mcp__tidehand__tidehand_0');
  if (bridgeDecision.behavior !== 'allow') throw new Error('bridge-denied');
  yield { type: 'system', subtype: 'init', session_id: 'claude-sess-1' };
  const server = options.mcpServers.tidehand;
  let called;
  if (server.type === 'http') {
    const rpc = async (id, method, params) => {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(server.headers ?? {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      const text = await res.text();
      if (res.headers.get('content-type')?.includes('text/event-stream')) {
        const dataLines = text.split(/\\r?\\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
        return JSON.parse(dataLines[dataLines.length - 1]);
      }
      return JSON.parse(text);
    };
    await rpc(1, 'initialize', {});
    const listed = await rpc(2, 'tools/list', {});
    called = await rpc(3, 'tools/call', { name: listed.result.tools[0].name, arguments: { value: 42 } });
  } else {
    const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });
    const pending = new Map();
    lines.on('line', line => {
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
    });
    const rpc = (id, method, params) => new Promise(resolve => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
    });
    await rpc(1, 'initialize', {});
    const listed = await rpc(2, 'tools/list', {});
    called = await rpc(3, 'tools/call', { name: listed.result.tools[0].name, arguments: { value: 42 } });
    child.kill();
  }
  const payload = called.result.content[0].text;
  yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Tool result: ' + payload } } };
  yield { type: 'result', subtype: 'success', is_error: false, result: 'Tool result: ' + payload, usage: { input_tokens: 5, output_tokens: 7 } };
}
`,
    );
    const claude = createClaude(processes, join(dir, 'profiles'));
    equal(claude.tools, true);
    const toolCalls: Array<{ name: string; input: Data }> = [];
    const output = await claude.run({
      connection: {
        id: 'conn-claude',
        version: 1,
        name: 'Claude',
        kind: 'claude',
        enabled: true,
        identityEpoch: 1,
        executable: fakeSdk,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'claude-sonnet-5',
      credentials: { apiKey: 'sk-ant-test' },
      messages: [{ role: 'user', content: '/help check tool' }],
      tools: [{ name: 'calc', description: 'Compute', inputSchema: { type: 'object' } }],
      sessionMode: 'new_owned',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      async callTool(_id, name, input) {
        toolCalls.push({ name, input });
        return { sum: Number(input.value) + 1 };
      },
      async ask() {
        return {};
      },
    });
    equal(toolCalls.length, 1);
    equal(toolCalls[0].name, 'calc');
    deepEqual(toolCalls[0].input, { value: 42 });
    match(output.text ?? '', /43/);
    equal(output.handle, 'claude-sess-1');
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenCode ACP harness runs controlled MCP bridge, denies native permissions, and protects slash prompts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-opencode-test-'));
  const processes = new ChildProcesses();
  try {
    const fakeCli = join(dir, 'fake-opencode');
    await writeFile(
      fakeCli,
      `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
let mcpServer;
const pending = new Map();
let reqId = 100;
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');

lines.on('line', async line => {
  const frame = JSON.parse(line);
  if (frame.id !== undefined && !frame.method) {
    pending.get(frame.id)?.(frame.result);
    pending.delete(frame.id);
    return;
  }
  const askHost = (method, params) => new Promise(resolve => {
    const id = ++reqId;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
  if (frame.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
  }
  if (frame.method === 'session/new') {
    mcpServer = frame.params.mcpServers?.[0];
    return send({
      jsonrpc: '2.0', id: frame.id,
      result: {
        sessionId: 'acp-sess-1',
        configOptions: [{ id: 'model', currentValue: 'openai/gpt-5.5', options: [{ value: 'openai/gpt-5.5', name: 'GPT-5.5' }] }],
      },
    });
  }
  if (frame.method === 'session/set_config_option') {
    return send({
      jsonrpc: '2.0', id: frame.id,
      result: { configOptions: [{ id: 'model', currentValue: frame.params.value }] },
    });
  }
  if (frame.method === 'session/prompt') {
    const text = frame.params.prompt?.[0]?.text ?? '';
    if (text.startsWith('/')) throw new Error('unescaped-slash');
    const nativePerm = await askHost('session/request_permission', { sessionId: 'acp-sess-1', toolCall: { name: 'shell' } });
    if (nativePerm?.outcome?.outcome !== 'cancelled') throw new Error('native-perm-not-cancelled');
    const child = spawn(mcpServer.command, mcpServer.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const mcpLines = createInterface({ input: child.stdout });
    const mcpPending = new Map();
    mcpLines.on('line', l => { const m = JSON.parse(l); mcpPending.get(m.id)?.(m); });
    const callMcp = (id, method, params) => new Promise(r => {
      mcpPending.set(id, r);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
    });
    await callMcp(1, 'initialize', {});
    const listed = await callMcp(15, 'tools/list', {});
    const exposedName = listed.result.tools[0].name;
    const bridgePerm = await askHost('session/request_permission', { sessionId: 'acp-sess-1', toolCall: { name: 'mcp__tidehand__' + exposedName } });
    if (bridgePerm?.outcome?.outcome !== 'selected') throw new Error('bridge-perm-denied');
    const called = await callMcp(2, 'tools/call', { name: exposedName, arguments: { q: 'ping' } });
    child.kill();
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ACP:' + called.result.content[0].text } } },
    });
    return send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn', usage: { total_tokens: 12 } } });
  }
});
`,
    );
    await chmod(fakeCli, 0o755);
    const opencode = createOpenCode(processes, join(dir, 'sessions'));
    equal(opencode.tools, true);
    const calledTools: string[] = [];
    const output = await opencode.run({
      connection: {
        id: '11111111-1111-4111-8111-111111111111',
        version: 1,
        name: 'OpenCode',
        kind: 'opencode',
        enabled: true,
        identityEpoch: 1,
        executable: fakeCli,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'openai/gpt-5.5',
      credentials: { apiKey: 'sk-test' },
      messages: [{ role: 'user', content: '/reset should remain plain text' }],
      tools: [{ name: 'ping_tool', description: 'Ping', inputSchema: { type: 'object' } }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      async callTool(_id, name, input) {
        calledTools.push(name);
        return { pong: input.q };
      },
      async ask() {
        return {};
      },
    });
    deepEqual(calledTools, ['ping_tool']);
    match(output.text ?? '', /pong/);
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Standalone ACP plugin engine registers locally, reports catalog, and fails closed on undeclared capabilities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-plugin-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  const processes = new ChildProcesses();
  try {
    const fakeAgent = join(dir, 'fake-acp-plugin');
    await writeFile(
      fakeAgent,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({ jsonrpc: '2.0', id: f.id, result: { protocolVersion: 1 } });
  if (f.method === 'session/new') {
    return send({
      jsonrpc: '2.0', id: f.id,
      result: { sessionId: 'p-1', configOptions: [{ id: 'model', currentValue: 'local-pro', options: [{ value: 'local-pro', name: 'Local Pro', efforts: ['low', 'high'] }] }] },
    });
  }
  if (f.method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id: f.id, result: { configOptions: [{ id: 'model', currentValue: f.params.value }] } });
  }
  if (f.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'p-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Plugin OK' } } } });
    return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );
    await chmod(fakeAgent, 0o755);
    const models = createModels(store, secrets, { runtimeRoot: join(dir, 'rt') });
    const conn = (await models.handlers['models.registerAcpPlugin']({
      protocol: 'acp',
      pluginId: 'demo-pack',
      engineId: 'local-agent',
      name: 'Demo ACP Engine',
      command: fakeAgent,
      args: [],
      capabilities: { tools: false, permissionGate: false, efforts: true },
      models: [],
    })) as Data;
    equal(conn.pluginEngineId, 'acp-plugin:demo-pack:local-agent');
    const catalog = (await models.handlers['models.refreshCatalog']({ connectionId: conn.id })) as Data[];
    equal(catalog.length, 1);
    equal(catalog[0].id, 'local-pro');

    // Fail-closed when tools are requested on an engine that did not declare `tools: true`.
    const pluginRuntime = createAcpPluginRuntime(processes);
    await rejects(
      () =>
        pluginRuntime.run({
          connection: store.get('model_connections', String(conn.id)) as never,
          modelId: 'local-pro',
          credentials: {},
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ name: 't', inputSchema: {} }],
          sessionMode: 'new_ephemeral',
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      (error) => error instanceof HostError && error.code === 'MODEL_TOOLS_UNVERIFIED',
    );

    // Fail-closed when strict permission gate is requested but undeclared.
    await rejects(
      () =>
        pluginRuntime.run({
          connection: store.get('model_connections', String(conn.id)) as never,
          modelId: 'local-pro',
          credentials: {},
          strictPermissionGate: true,
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          sessionMode: 'new_ephemeral',
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      (error) => error instanceof HostError && error.code === 'MODEL_PERMISSION_GATE_UNSUPPORTED',
    );

    // Excluded from auxiliary/subagent role defaults.
    await rejects(
      async () =>
        models.handlers['models.setRoleDefault']({
          role: 'subagent',
          expectedVersion: 0,
          selection: { kind: 'direct', connectionId: conn.id, modelId: 'local-pro' },
        }),
      (error) => error instanceof HostError && error.code === 'MODEL_SOURCE_INCOMPATIBLE',
    );

    await models.close?.();
  } finally {
    await processes.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('OAuth flows cover SuperGrok browser OIDC, OpenRouter PKCE, device code cancel/retry, and single-flight refresh', async () => {
  const secrets = memorySecrets();
  const nowMs = 1_700_000_000_000;
  let devicePollCount = 0;
  let refreshCount = 0;

  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          authorization_endpoint: 'https://auth.x.ai/oauth2/authorize',
          token_endpoint: 'https://auth.x.ai/oauth2/token',
        }),
        { status: 200 },
      );
    }
    if (url === 'https://auth.x.ai/oauth2/token') {
      const body = String(init?.body ?? '');
      if (body.includes('grant_type=refresh_token')) {
        refreshCount++;
        return new Response(
          JSON.stringify({
            access_token: 'grok-access-refreshed',
            refresh_token: 'grok-refresh-2',
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      ok(body.includes('code_challenge=') && body.includes('code_verifier='));
      return new Response(
        JSON.stringify({
          access_token: 'grok-access-1',
          refresh_token: 'grok-refresh-1',
          expires_in: 60,
          email: 'user@x.ai',
        }),
        { status: 200 },
      );
    }
    if (url === 'https://github.com/login/device/code') {
      return new Response(
        JSON.stringify({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 300,
          interval: 1,
        }),
        { status: 200 },
      );
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      devicePollCount++;
      if (devicePollCount === 1) {
        return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 });
      }
      return new Response(JSON.stringify({ access_token: 'ghu_copilot_token', login: 'octocat' }), { status: 200 });
    }
    if (url.includes('/copilot_internal/v2/token')) {
      return new Response(
        JSON.stringify({
          token: 'tid=copilot-session-1;proxy-ep=proxy.individual.githubcopilot.com',
          expires_at: Math.floor(nowMs / 1000) + 1800,
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const oauth = createOAuthService(secrets, {
    fetchImpl: fetchMock,
    now: () => nowMs,
    sleep: async () => {},
    callbackPortOverride: 0,
  });

  try {
    // 1. SuperGrok OIDC + CORS/PNA callback + single-flight proactive refresh
    const grok = await oauth.start('xai-api');
    equal(grok.flow, 'grok-oidc');
    ok(grok.authUrl?.startsWith('https://auth.x.ai/oauth2/authorize'));
    const parsedAuth = new URL(grok.authUrl!);
    const redirectUri = parsedAuth.searchParams.get('redirect_uri')!;
    const state = parsedAuth.searchParams.get('state')!;
    const preflight = await fetch(redirectUri, { method: 'OPTIONS', headers: { Origin: 'https://accounts.x.ai' } });
    equal(preflight.status, 204);
    equal(preflight.headers.get('access-control-allow-private-network'), 'true');
    const cb = await fetch(`${redirectUri}?code=xai-code&state=${encodeURIComponent(state)}`);
    equal(cb.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const grokStatus = oauth.status(grok.sessionId);
    equal(grokStatus.phase, 'authorized');
    equal(grokStatus.accountLabel, 'user@x.ai');
    const consumed = oauth.consumeAuthorized(grok.sessionId);
    await secrets.set('secret-grok', JSON.stringify({ apiKey: consumed.blob.access_token, oauth: consumed.blob }));

    // Trigger concurrent refresh when token is within 120s margin — single-flight should issue exactly 1 HTTP refresh!
    const [r1, r2] = await Promise.all([
      oauth.resolveCredentials('secret-grok'),
      oauth.resolveCredentials('secret-grok'),
    ]);
    equal(r1?.apiKey, 'grok-access-refreshed');
    equal(r2?.apiKey, 'grok-access-refreshed');
    equal(refreshCount, 1);

    // 2. GitHub Copilot device code flow: pending -> authorized
    const copilot = await oauth.start('github-copilot');
    equal(copilot.flow, 'device-code');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const copilotDone = oauth.status(copilot.sessionId);
    equal(copilotDone.phase, 'authorized');
    equal(copilotDone.userCode, 'ABCD-1234');
    equal(copilotDone.accountLabel, 'octocat');

    // 3. Cancel in-flight device code flow cleanly
    devicePollCount = -10;
    const toCancel = await oauth.start('github-copilot');
    oauth.cancel(toCancel.sessionId);
    await rejects(
      async () => oauth.status(toCancel.sessionId),
      (error) => error instanceof HostError && error.code === 'MODEL_AUTH_FLOW_UNAVAILABLE',
    );
  } finally {
    oauth.close();
  }
});

test('Multi-account pool placement, merge/split, and acceptTasks pause behave as specified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-pool-test-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  try {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('device/code')) {
        return new Response(
          JSON.stringify({
            device_code: 'd1',
            user_code: 'CODE-1',
            verification_uri: 'https://github.com/login/device',
            expires_in: 300,
            interval: 1,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/copilot_internal/v2/token')) {
        return new Response(
          JSON.stringify({
            token: 'tid=copilot-session-pool;proxy-ep=proxy.individual.githubcopilot.com',
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          access_token: 'tok-' + Math.random().toString(16).slice(2),
          login: 'user-' + Math.random().toString(16).slice(2),
        }),
        { status: 200 },
      );
    };
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'rt'),
      oauthOptions: { fetchImpl: fetchMock, sleep: async () => {} },
    });

    const s1 = (await models.handlers['models.startOAuth']({ presetId: 'github-copilot' })) as Data;
    await new Promise((r) => setTimeout(r, 40));
    const c1 = (await models.handlers['models.commitOAuthConnection']({
      sessionId: s1.sessionId,
      poolMode: 'pooled',
    })) as Data;

    const s2 = (await models.handlers['models.startOAuth']({ presetId: 'github-copilot' })) as Data;
    equal(s2.hasExistingPoolPeers, true);
    await new Promise((r) => setTimeout(r, 40));
    // Choose standalone first: should NOT create a 2-account pool yet.
    const c2 = (await models.handlers['models.commitOAuthConnection']({
      sessionId: s2.sessionId,
      poolMode: 'standalone',
    })) as Data;
    let listed = (await models.handlers['models.list']({})) as Data;
    equal(
      (listed.routes as Data[]).some((r) => r.accountPool === true),
      false,
    );

    // Merge c2 into pool -> automatic account pool appears with both accounts.
    const merged = (await models.handlers['models.setPoolMembership']({
      connectionId: c2.id,
      expectedVersion: c2.version,
      pooled: true,
    })) as Data;
    listed = (await models.handlers['models.list']({})) as Data;
    const pool = (listed.routes as Data[]).find((r) => r.accountPool === true);
    ok(pool);
    equal((pool.candidates as Data[]).length, 2);

    // Pause acceptTasks on c1 -> excluded from new route preview with MODEL_ACCOUNT_PAUSED.
    await models.handlers['models.setAccountPolicy']({
      connectionId: c1.id,
      expectedVersion: c1.version,
      acceptTasks: false,
      limit: 2,
    });
    const preview = (await models.handlers['models.preview']({
      selection: {
        kind: 'providerRoute',
        routeId: pool.id,
        modelKey: (listed.models as Data[]).find((m) => m.connectionId === c1.id)!.modelKey,
      },
    })) as Data;
    const c1Candidate = (preview.candidates as Data[]).find((c) => c.connectionId === c1.id);
    equal(c1Candidate?.status, 'ineligible');
    equal(c1Candidate?.reason, 'MODEL_ACCOUNT_PAUSED');

    // Split c2 back out -> only 1 pooled account remains.
    await models.handlers['models.setPoolMembership']({
      connectionId: c2.id,
      expectedVersion: merged.version,
      pooled: false,
    });
    listed = (await models.handlers['models.list']({})) as Data;
    equal(
      (listed.routes as Data[]).some((r) => r.accountPool === true),
      false,
    );

    await models.close?.();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Local config auto-scan reads all 5 sources read-only, redacts secrets, flags conflicts, and makes zero writes before confirm', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-local-import-'));
  const fakeHome = join(dir, 'home');
  const store = openWorkspace(join(dir, 'ws'));
  const secrets = memorySecrets();
  try {
    await mkdir(join(fakeHome, '.claude'), { recursive: true });
    await writeFile(
      join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'claude-sonnet-5',
        env: {
          ANTHROPIC_BASE_URL: 'https://claude-relay.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-ant-super-secret-9999',
        },
      }),
    );

    await mkdir(join(fakeHome, '.codex'), { recursive: true });
    await writeFile(
      join(fakeHome, '.codex', 'config.toml'),
      `
model = "gpt-5.5"
[model_providers.relay]
name = "Codex Relay"
base_url = "https://codex-relay.example.com/v1"
wire_api = "responses"
`,
    );
    await writeFile(join(fakeHome, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-codex-secret-8888' }));

    await mkdir(join(fakeHome, '.config', 'opencode'), { recursive: true });
    await writeFile(
      join(fakeHome, '.config', 'opencode', 'opencode.jsonc'),
      `{
      // OpenCode JSONC fixture
      "provider": {
        "deepseek": {
          "name": "DeepSeek Local",
          "options": { "baseURL": "https://api.deepseek.com/v1", "apiKey": "sk-ds-secret-7777" },
          "models": { "deepseek-chat": { "name": "DeepSeek Chat" } }
        }
      }
    }`,
    );

    await mkdir(join(fakeHome, '.config', 'alma'), { recursive: true });
    const almaDb = new DatabaseSync(join(fakeHome, '.config', 'alma', 'chat_threads.db'));
    almaDb.exec(
      `CREATE TABLE providers (id TEXT, name TEXT, type TEXT, api_key TEXT, models TEXT, base_url TEXT, enabled INTEGER, api_format TEXT, is_response_api INTEGER, custom_headers TEXT);`,
    );
    almaDb
      .prepare(`INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(
        'alma-1',
        'Alma OpenAI',
        'openai',
        'sk-alma-secret-6666',
        '["gpt-5.5"]',
        'https://alma-relay.example.com/v1',
        1,
        'openai-responses',
        1,
        null,
      );
    almaDb.close();

    await mkdir(join(fakeHome, '.cc-switch'), { recursive: true });
    const ccDb = new DatabaseSync(join(fakeHome, '.cc-switch', 'cc-switch.db'));
    ccDb.exec(`CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT);`);
    ccDb.prepare(`INSERT INTO providers VALUES (?,?,?,?)`).run(
      'cc-1',
      'claude',
      'CC Switch Mirror',
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'https://cc-switch.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-cc-secret-5555' },
        model: 'claude-opus-5',
      }),
    );
    ccDb.close();

    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'rt'),
      localScanContext: () => ({ home: fakeHome, env: {} }),
    });

    // Seed one existing connection to verify conflict detection.
    await models.handlers['models.saveConnection']({
      kind: 'pi',
      name: 'Existing DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
    });

    const preview = (await models.handlers['models.previewLocalImport']({})) as {
      id: string;
      sources: Data[];
      rows: Data[];
    };
    equal(preview.sources.length, 5);
    equal(preview.rows.length, 5);

    // Zero raw secrets in preview payload!
    const serialized = JSON.stringify(preview);
    for (const secret of [
      'sk-ant-super-secret-9999',
      'sk-codex-secret-8888',
      'sk-ds-secret-7777',
      'sk-alma-secret-6666',
      'sk-cc-secret-5555',
    ]) {
      equal(serialized.includes(secret), false);
    }

    // Conflict flagged for DeepSeek endpoint.
    const dsRow = preview.rows.find((r) => r.source === 'opencode');
    ok(dsRow?.conflict);
    equal((dsRow.conflict as Data).kind, 'endpoint');

    // Zero writes before confirm!
    equal(store.list('model_connections').length, 1);

    // Confirm only Claude Code + Alma rows.
    const claudeRow = preview.rows.find((r) => r.source === 'claude-code')!;
    const almaRow = preview.rows.find((r) => r.source === 'alma')!;
    const committed = (await models.handlers['models.commitLocalImport']({
      id: preview.id,
      rows: [claudeRow.id, almaRow.id],
    })) as Data[];
    equal(
      committed.every((r) => r.ok === true),
      true,
    );
    equal(store.list('model_connections').length, 3);

    // Cloud guidance read-only check.
    await mkdir(join(fakeHome, '.aws'), { recursive: true });
    await writeFile(join(fakeHome, '.aws', 'credentials'), '[default]\naws_access_key_id=dummy\n');
    const guidance = await inspectCloudAndLocalGuidance(fakeHome, {}, false);
    equal(guidance.awsCredentialsDetected, true);
    equal(guidance.gcpAdcDetected, false);

    await models.close?.();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Picker favorites/recent, connection drag reorder, and switchOffer respect anti-duplicate & handoff boundaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-ux-parity-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  try {
    let failMode: 'rate_limit' | 'unknown' | 'ok' = 'rate_limit';
    const fakePi: Runtime = {
      tools: true,
      async run(input) {
        if (input.connection.name === 'Primary' && failMode === 'rate_limit') {
          input.sent();
          throw new RunError('MODEL_RATE_LIMITED', 'unexecuted', false);
        }
        if (input.connection.name === 'Primary' && failMode === 'unknown') {
          input.sent();
          throw new Error('network dropped mid-flight');
        }
        input.sent();
        input.accepted();
        input.delta('Backup answered');
        return { text: 'Backup answered' };
      },
    };
    const models = createModels(store, secrets, { runtimeRoot: join(dir, 'rt'), runtimes: { pi: fakePi } });
    const c1 = (await models.handlers['models.saveConnection']({
      kind: 'pi',
      name: 'Primary',
      baseUrl: 'https://primary.example.com/v1',
      configuredModels: true,
      models: [{ modelId: 'm1', name: 'Model One' }],
    })) as Data;
    const c2 = (await models.handlers['models.saveConnection']({
      kind: 'pi',
      name: 'Backup',
      baseUrl: 'https://backup.example.com/v1',
      configuredModels: true,
      models: [{ modelId: 'm2', name: 'Model Two' }],
    })) as Data;

    // 1. Drag reorder connections
    await models.handlers['models.reorderConnections']({ connectionIds: [c2.id, c1.id] });
    const listed = (await models.handlers['models.list']({})) as Data;
    deepEqual(
      (listed.connections as Data[]).map((c) => c.id),
      [c2.id, c1.id],
    );

    // 2. Picker favorites & recent persistence
    const sel1: ModelSelection = { kind: 'direct', connectionId: String(c1.id), modelId: 'm1' };
    await models.handlers['models.toggleFavorite']({ selection: sel1 });
    await models.handlers['models.recordRecent']({ selection: sel1 });
    const withPrefs = (await models.handlers['models.list']({})) as Data;
    equal(((withPrefs.pickerPrefs as Data).favorites as Data[]).length, 1);
    equal(((withPrefs.pickerPrefs as Data).recent as Data[]).length, 1);

    // 3. SwitchOffer when autoFallback is OFF and primary fails without executing
    const route = (await models.handlers['models.saveRoute']({
      name: 'Manual Switch Route',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: false,
      candidates: [
        { connectionId: c1.id, modelId: 'm1', enabled: true },
        { connectionId: c2.id, modelId: 'm2', enabled: true },
      ],
    })) as Data;

    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs);
    runtime.configure(domains, models);
    runtime.resume();

    const bot = (await domains.handlers['bots.save']({
      name: 'SwitchBot',
      role: 'Helper',
      selection: { kind: 'modelRoute', routeId: route.id },
    })) as Data;

    const sent = (await domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-switch-1',
      text: 'Run with primary',
    })) as { runId: string; sessionId: string };
    const failedRun = await runtime.runs.wait(sent.runId);
    equal(failedRun.status, 'failed');
    equal(failedRun.error, 'MODEL_RATE_LIMITED');
    ok(failedRun.switchOffer);
    equal(failedRun.switchOffer.candidate.connectionId, c2.id);
    equal(failedRun.switchOffer.candidate.requiresHandoff, true);

    // Switch this time only -> starts retry with modelOverride, does NOT mutate bot.selection!
    const switched = (await domains.handlers['conversations.retry']({
      botId: bot.id,
      runId: failedRun.id,
      requestId: 'req-switch-once',
      modelOverride: failedRun.switchOffer.candidate.selection,
    })) as { runId: string };
    const retried = await runtime.runs.wait(switched.runId);
    equal(retried.status, 'succeeded');
    equal(retried.text, 'Backup answered');
    const botAfter = (await domains.handlers['bots.get']({ id: bot.id })) as Data;
    deepEqual(botAfter.selection, { kind: 'modelRoute', routeId: route.id });

    // Unknown outcome -> NO switchOffer, and retry with modelOverride refused!
    failMode = 'unknown';
    const sent2 = (await domains.handlers['conversations.send']({
      botId: bot.id,
      sessionId: sent.sessionId,
      requestId: 'req-unknown',
      text: 'Trigger unknown',
    })) as { runId: string };
    const unknownRun = await runtime.runs.wait(sent2.runId);
    equal(unknownRun.needsVerification, true);
    equal(unknownRun.switchOffer, undefined);
    await rejects(
      async () =>
        domains.handlers['conversations.retry']({
          botId: bot.id,
          runId: unknownRun.id,
          requestId: 'req-unknown-switch',
          modelOverride: { kind: 'direct', connectionId: String(c2.id), modelId: 'm2' },
        }),
      (error) => error instanceof HostError && error.code === 'RUN_NEEDS_VERIFICATION',
    );

    await runtime.shutdown();
    await models.close?.();
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
