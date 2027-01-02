import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect as connectTcp, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { HostError, type Data, type PreparedRun, type Run } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { createAcpToolBridge } from './acp/http-mcp-bridge';
import { createCacheCompatPort } from './cache-compat';
import { createClaude } from './claude';
import {
  clearRetiredClaudeSessionsForTest,
  createClaudeCompactContextResolver,
  isClaudeSessionRetired,
} from './claude-compact-context';
import { createNativeClaudeClient } from './claude-native-client';
import { resolvePromptCacheKey } from './dispatch-handoff';
import { DEFAULT_MODEL_CONTEXT_WINDOW } from './metadata-catalog';
import { applyAnthropicCompat, applyOpenAiChatCompat, resolveProviderCompat } from './model-compat';
import { sanitizePromptMessageNul, sanitizeToolOutputNul, stripNulChars } from './nul-sanitize';
import { createPi, resolvePiSessionWindowAndTarget } from './pi';
import { dispatchPiProxyUpstream } from './pi-proxy-outbound';
import { ChildProcesses, processEnv } from './process';
import { defaultInlineMediaBudget } from './request-size-control';
import { TurnStallWatchdog } from './turn-stall-watchdog';
import type { Connection, RuntimeInput } from './types';

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    version: 1,
    name: 'Test Provider',
    kind: 'pi',
    protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:1',
    authMode: 'api-key',
    enabled: true,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    identityEpoch: 1,
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeSubagentRun(runId: string, ephemeralSubagent = true): Run {
  return {
    id: runId,
    version: 1,
    status: 'running',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      executor: { kind: 'bot', id: 'bot-main' },
      trigger: 'object_call',
      target: { kind: 'bot', id: 'bot-main' },
      input: { prompt: 'Analyze module' },
      ...(ephemeralSubagent ? { origin: { kind: 'subagent', ephemeralSubagent: true } } : {}),
    },
  } as unknown as Run;
}

test('[V01] resolvePromptCacheKey generates deterministic <=35-char th_sub_* keys for ephemeral subagent runs across protocols', async () => {
  const preparedEphemeral: PreparedRun = {
    sessionMode: 'new_ephemeral',
    messages: [{ role: 'user', content: 'Inspect files' }],
    tools: [],
  };
  const runA = makeSubagentRun('run-subagent-alpha');
  const runB = makeSubagentRun('run-subagent-beta');

  const keyA1 = resolvePromptCacheKey(runA, preparedEphemeral, undefined);
  const keyA2 = resolvePromptCacheKey(runA, preparedEphemeral, undefined);
  const keyB = resolvePromptCacheKey(runB, preparedEphemeral, undefined);

  assert.ok(keyA1 && keyA1.startsWith('th_sub_'));
  assert.equal(keyA1.length, 35);
  assert.equal(keyA1, keyA2, 'multi-step turns within the same child run must reuse the exact prefix key');
  assert.notEqual(keyA1, keyB, 'sibling subagents and rework attempts must receive isolated cache keys');

  const genericEphemeralRun = makeSubagentRun('run-generic-ephemeral', false);
  const genericKey = resolvePromptCacheKey(genericEphemeralRun, preparedEphemeral, undefined);
  assert.equal(genericKey, undefined, 'non-subagent side questions must not fabricate a promptCacheKey');

  // Verify outbound wire propagation across openai-chat, openai-responses, and ChatGPT SIWC.
  const captured: Array<{ path: string; headers: Data; body: Data }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    captured.push({
      path: req.url ?? '',
      headers: req.headers as unknown as Data,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [], output: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const buildRuntimeInput = (conn: Connection): RuntimeInput => ({
      connection: conn,
      modelId: 'gpt-5.4-mini',
      promptCacheKey: keyA1,
      credentials: { apiKey: 'sk-test-token' },
      messages: [
        { role: 'system', content: 'System rules' },
        { role: 'user', content: 'Step 1' },
      ],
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
    });

    // 1. openai-chat step 1 & step 2
    const chatConn = makeConnection({ protocol: 'openai-chat', baseUrl });
    await dispatchPiProxyUpstream({
      input: buildRuntimeInput(chatConn),
      protocol: 'openai-chat',
      destination: baseUrl,
      actionPath: 'chat/completions',
      isChatGptSiwc: false,
      activeCredentials: { apiKey: 'sk-test-token' },
      mediaBudget: defaultInlineMediaBudget('gpt-5.4-mini'),
      content: { model: 'gpt-5.4-mini', stream: false },
      continuation: [],
      responsesContinuation: [],
      exposedTools: [],
      incomingHeaders: {},
      upstreamSignal: new AbortController().signal,
      accepted: false,
    });

    // 2. openai-responses
    const respConn = makeConnection({ protocol: 'openai-responses', baseUrl });
    await dispatchPiProxyUpstream({
      input: buildRuntimeInput(respConn),
      protocol: 'openai-responses',
      destination: baseUrl,
      actionPath: 'responses',
      isChatGptSiwc: false,
      activeCredentials: { apiKey: 'sk-test-token' },
      mediaBudget: defaultInlineMediaBudget('gpt-5.4-mini'),
      content: { model: 'gpt-5.4-mini', stream: false },
      continuation: [],
      responsesContinuation: [],
      exposedTools: [],
      incomingHeaders: {},
      upstreamSignal: new AbortController().signal,
      accepted: false,
    });

    // 3. ChatGPT SIWC
    const siwcConn = makeConnection({
      protocol: 'openai-responses',
      presetId: CHATGPT_SIWC_PRESET_ID,
      authMode: 'oauth',
      baseUrl,
    });
    await dispatchPiProxyUpstream({
      input: buildRuntimeInput(siwcConn),
      protocol: 'openai-responses',
      destination: baseUrl,
      actionPath: 'responses',
      isChatGptSiwc: true,
      activeCredentials: { apiKey: 'siwc-token' },
      mediaBudget: defaultInlineMediaBudget('gpt-5.4-mini'),
      content: { model: 'gpt-5.4-mini', stream: true },
      continuation: [],
      responsesContinuation: [],
      exposedTools: [],
      incomingHeaders: {},
      upstreamSignal: new AbortController().signal,
      accepted: false,
    });

    assert.equal(captured.length, 3);
    assert.equal(captured[0]!.body.prompt_cache_key, keyA1);
    assert.equal(captured[1]!.body.prompt_cache_key, keyA1);
    assert.equal(captured[2]!.body.prompt_cache_key, keyA1);
    assert.equal(captured[2]!.headers['session-id'], keyA1);
  } finally {
    server.close();
  }
});

test('[V02] multi-provider reasoning none/off & active tier mapping + HTTP 400 auto-demotion cached in cacheCompat', async () => {
  // 1. DeepSeek, Volcengine/Doubao, Moonshot/Kimi, Zhipu/Z.ai -> thinking_type_toggle
  const deepseekCompat = resolveProviderCompat({
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-reasoner',
    protocol: 'openai-chat',
  });
  assert.equal(deepseekCompat.thinkingPatchMode, 'thinking_type_toggle');
  assert.equal(deepseekCompat.supportsReasoningEffort, true);
  assert.deepEqual(
    applyOpenAiChatCompat({ model: 'deepseek-reasoner', reasoning_effort: 'high' }, deepseekCompat, 'none').thinking,
    { type: 'disabled' },
  );
  assert.equal(
    applyOpenAiChatCompat({ model: 'deepseek-reasoner', reasoning_effort: 'high' }, deepseekCompat, 'none')
      .reasoning_effort,
    undefined,
  );
  assert.deepEqual(applyOpenAiChatCompat({ model: 'deepseek-reasoner' }, deepseekCompat, 'high').thinking, {
    type: 'enabled',
  });

  const volcCompat = resolveProviderCompat({
    presetId: 'volcengine-api',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelId: 'doubao-seed-1.6',
    protocol: 'openai-chat',
  });
  assert.equal(volcCompat.thinkingPatchMode, 'thinking_type_toggle');
  assert.equal(volcCompat.supportsReasoningEffort, false);
  assert.deepEqual(applyOpenAiChatCompat({ model: 'doubao-seed-1.6' }, volcCompat, 'none').thinking, {
    type: 'disabled',
  });
  assert.deepEqual(applyOpenAiChatCompat({ model: 'doubao-seed-1.6' }, volcCompat, 'medium').thinking, {
    type: 'enabled',
  });

  const kimiCompat = resolveProviderCompat({
    baseUrl: 'https://api.kimi.com/v1',
    modelId: 'kimi-k2.5',
    protocol: 'openai-chat',
  });
  assert.equal(kimiCompat.thinkingPatchMode, 'thinking_type_toggle');
  assert.equal(kimiCompat.supportsReasoningEffort, false);
  assert.deepEqual(applyOpenAiChatCompat({ model: 'kimi-k2.5' }, kimiCompat, 'none').thinking, { type: 'disabled' });
  assert.deepEqual(applyOpenAiChatCompat({ model: 'kimi-k2.5' }, kimiCompat, 'low').thinking, { type: 'enabled' });

  const zhipuCompat = resolveProviderCompat({
    baseUrl: 'https://api.z.ai/api/paas/v4',
    modelId: 'glm-5',
    protocol: 'openai-chat',
  });
  assert.equal(zhipuCompat.thinkingPatchMode, 'thinking_type_toggle');
  assert.deepEqual(applyOpenAiChatCompat({ model: 'glm-5' }, zhipuCompat, 'none').thinking, { type: 'disabled' });
  assert.deepEqual(applyOpenAiChatCompat({ model: 'glm-5' }, zhipuCompat, 'xhigh').thinking, { type: 'enabled' });

  const qwenCompat = resolveProviderCompat({
    presetId: 'qwen-token-plan',
    baseUrl: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    modelId: 'qwen3-max',
    protocol: 'openai-chat',
  });
  assert.equal(qwenCompat.thinkingPatchMode, 'qwen_enable_thinking');
  assert.equal(applyOpenAiChatCompat({ model: 'qwen3-max' }, qwenCompat, 'none').enable_thinking, false);
  assert.equal(applyOpenAiChatCompat({ model: 'qwen3-max' }, qwenCompat, 'medium').enable_thinking, true);

  const minimaxCompat = resolveProviderCompat({
    presetId: 'minimax-global',
    baseUrl: 'https://api.minimax.io/v1',
    modelId: 'MiniMax-M4',
    protocol: 'openai-chat',
  });
  assert.equal(minimaxCompat.thinkingPatchMode, 'minimax_reasoning_split');
  assert.equal(applyOpenAiChatCompat({ model: 'MiniMax-M4' }, minimaxCompat, 'none').reasoning_split, false);
  assert.equal(applyOpenAiChatCompat({ model: 'MiniMax-M4' }, minimaxCompat, 'high').reasoning_split, true);

  // 2. Anthropic Messages: effort === 'none' explicitly emits thinking: { type: 'disabled' } even on adaptive models
  const claudeAdaptiveCompat = resolveProviderCompat({
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-opus-5',
    protocol: 'anthropic-messages',
  });
  assert.equal(claudeAdaptiveCompat.forceAdaptiveThinking, true);
  const claudeOff = applyAnthropicCompat({ model: 'claude-opus-5', max_tokens: 4096 }, claudeAdaptiveCompat, 'none');
  assert.deepEqual(claudeOff.thinking, { type: 'disabled' });
  assert.equal(claudeOff.output_config, undefined);

  const kimiAnthropicCompat = resolveProviderCompat({
    presetId: 'moonshot-kimi-code',
    baseUrl: 'https://api.kimi.com/coding',
    modelId: 'kimi-for-coding',
    protocol: 'anthropic-messages',
  });
  assert.deepEqual(
    applyAnthropicCompat({ model: 'kimi-for-coding', max_tokens: 4096 }, kimiAnthropicCompat, 'none').thinking,
    { type: 'disabled' },
  );

  // 3. HTTP 400 auto-demotion retry & route-level cacheCompat learning
  const dir = mkdtempSync(join(tmpdir(), 'th-v02-compat-'));
  const store = openWorkspace(dir);
  const cacheCompat = createCacheCompatPort(store);
  const receivedBodies: Data[] = [];
  const strictGateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    receivedBodies.push(parsed);
    if (parsed.thinking !== undefined) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'extra_forbidden', message: 'Unknown field: thinking' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise<void>((resolve) => strictGateway.listen(0, '127.0.0.1', resolve));
  const port = (strictGateway.address() as AddressInfo).port;
  const gatewayUrl = `http://127.0.0.1:${port}`;

  try {
    const conn = makeConnection({ presetId: 'deepseek', protocol: 'openai-chat', baseUrl: gatewayUrl });
    const makeDispatchCall = () =>
      dispatchPiProxyUpstream({
        input: {
          connection: conn,
          modelId: 'deepseek-chat',
          effort: 'none',
          promptCacheKey: 'th_sess_keep_cache',
          cacheCompat,
          credentials: { apiKey: 'sk-ds' },
          messages: [{ role: 'user', content: 'Hi\u0000there' }],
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
        },
        protocol: 'openai-chat',
        destination: gatewayUrl,
        actionPath: 'chat/completions',
        isChatGptSiwc: false,
        activeCredentials: { apiKey: 'sk-ds' },
        mediaBudget: defaultInlineMediaBudget('deepseek-chat'),
        content: { model: 'deepseek-chat', stream: false },
        continuation: [{ role: 'tool', tool_call_id: 'call_1', content: 'wsl\u0000output' }],
        responsesContinuation: [],
        exposedTools: [],
        incomingHeaders: {},
        upstreamSignal: new AbortController().signal,
        accepted: false,
      });

    // First call: injects thinking, receives 400, strips thinking once, succeeds, AND preserves prompt_cache_key!
    const first = await makeDispatchCall();
    assert.equal(first.upstream.status, 200);
    assert.equal(receivedBodies.length, 2);
    assert.deepEqual(receivedBodies[0]!.thinking, { type: 'disabled' });
    assert.equal(receivedBodies[1]!.thinking, undefined);
    assert.equal(receivedBodies[1]!.prompt_cache_key, 'th_sess_keep_cache');
    // Also verify [V08] NUL sanitization on outbound messages and tool continuation!
    assert.equal(JSON.stringify(receivedBodies[1]).includes('\\u0000'), false);
    assert.equal(((receivedBodies[1]!.messages as Data[])[0] as Data).content, 'Hithere');
    assert.equal(((receivedBodies[1]!.messages as Data[])[1] as Data).content, 'wsloutput');

    // Second call: cached 'thinking_param' policy skips thinking injection on first try (1 request, 0 retries)!
    const second = await makeDispatchCall();
    assert.equal(second.upstream.status, 200);
    assert.equal(receivedBodies.length, 3);
    assert.equal(receivedBodies[2]!.thinking, undefined);
    assert.equal(receivedBodies[2]!.prompt_cache_key, 'th_sess_keep_cache');
  } finally {
    strictGateway.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[V06] Claude native client filters ping & empty message_start/stop cycles from stall watchdog while counting input_json_delta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-v06-watchdog-'));
  const fakeBin = join(dir, 'fake-claude');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let initialized = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }) + '\\n');
    initialized = true;
    return;
  }
  if (msg.type === 'user' && initialized) {
    // Emit repeated pings and empty message_start -> message_delta(0) -> message_stop cycles
    const interval = setInterval(() => {
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'ping' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_empty', usage: { input_tokens: 10, output_tokens: 0 } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 0 } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'message_stop' } }) + '\\n');
    }, 15);
    interval.unref();
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(fakeBin, 0o755);

  const processes = new ChildProcesses();
  let substantiveEvents = 0;
  let stallTripped = false;
  const watchdog = new TurnStallWatchdog({
    turnStallMs: 90,
    sliceMs: 25,
    onStall: () => {
      stallTripped = true;
    },
  });

  const client = createNativeClaudeClient({
    processes,
    binary: fakeBin,
    defaultCwd: dir,
    workDir: dir,
    env: processEnv(dir, fakeBin),
  });
  client.notify = (ev) => {
    substantiveEvents += 1;
    watchdog.noteActivity(String(ev.type));
  };

  try {
    watchdog.arm();
    await client.call('start', { prompt: 'hello', nativeToolsEnabled: false });
    // real-wait: exercises TurnStallWatchdog real timer slice expiration
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.ok(
      substantiveEvents <= 2,
      `repeated ping and empty message cycles must stop emitting activity after initial message_start (got ${substantiveEvents})`,
    );
    assert.equal(stallTripped, true, 'TurnStallWatchdog must trip on schedule during pure ping/empty cycles');
  } finally {
    watchdog.dispose();
    client.close();
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[V06] Fresh AGENTS.md re-read on SessionStart(compact), ANTHROPIC_LOG stripping, WSL_UTF8=1, and post-tool refusal session poisoning recovery', async () => {
  clearRetiredClaudeSessionsForTest();
  const dir = mkdtempSync(join(tmpdir(), 'th-v06-compact-'));
  const wsDir = join(dir, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'AGENTS.md'), 'Rule v1: initial instruction');
  writeFileSync(join(wsDir, 'CLAUDE.md'), 'Native claude instruction that CLI loads itself');

  // 1. processEnv strips ANTHROPIC_LOG (case-insensitively) and injects WSL_UTF8=1 on win32
  const prevAnthropicLog = process.env.ANTHROPIC_LOG;
  process.env.ANTHROPIC_LOG = 'debug';
  try {
    const macEnv = processEnv(
      dir,
      '/usr/local/bin/claude',
      { ANTHROPIC_LOG: 'debug', anthropic_log: 'info' },
      'darwin',
    );
    assert.equal('ANTHROPIC_LOG' in macEnv, false);
    assert.equal('anthropic_log' in macEnv, false);
    assert.equal(macEnv.WSL_UTF8, undefined);

    const winEnv = processEnv(dir, 'C:\\claude.exe', { ANTHROPIC_LOG: 'debug' }, 'win32');
    assert.equal('ANTHROPIC_LOG' in winEnv, false);
    assert.equal(winEnv.WSL_UTF8, '1');
  } finally {
    if (prevAnthropicLog === undefined) delete process.env.ANTHROPIC_LOG;
    else process.env.ANTHROPIC_LOG = prevAnthropicLog;
  }

  // 2. Mid-turn AGENTS.md edit is freshly re-read on SessionStart(compact), skipping CLAUDE.md in native mode
  const resolver = createClaudeCompactContextResolver({
    systemPrompt: 'Base system prompt',
    executionProfile: {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
    },
    nativeToolsEnabled: true,
    fallbackContext: 'stale fallback',
  });
  assert.match(String(resolver()), /Rule v1: initial instruction/);
  writeFileSync(join(wsDir, 'AGENTS.md'), 'Rule v2: updated mid-turn before compaction');
  const freshAfterEdit = String(resolver());
  assert.match(freshAfterEdit, /Rule v2: updated mid-turn before compaction/);
  assert.doesNotMatch(freshAfterEdit, /Native claude instruction/);

  // If AGENTS.md is removed and only CLAUDE.md remains in native mode, skips CLAUDE.md and falls back cleanly
  rmSync(join(wsDir, 'AGENTS.md'));
  assert.equal(resolver(), 'stale fallback');
  writeFileSync(join(wsDir, 'AGENTS.md'), 'Rule v3: live compact hook read');

  // 3. End-to-end Claude runtime test: SessionStart(compact) hook, CLAUDE_CODE_MCP_STARTUP_WAIT_MS, and post-tool refusal recovery
  const stateFile = join(dir, 'fake-claude-state.json');
  writeFileSync(stateFile, JSON.stringify({ calls: [] }));
  const fakeClaude = join(dir, 'claude');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const callIndex = state.calls.length;
state.calls.push({
  args,
  mcpWait: process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS || null,
  anthropicLog: process.env.ANTHROPIC_LOG || null,
});
fs.writeFileSync(stateFile, JSON.stringify(state));

const rl = readline.createInterface({ input: process.stdin });
let compactHookSent = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }) + '\\n');
    return;
  }
  if (msg.type === 'control_response' && msg.response?.request_id === 'hook-compact-1') {
    const latest = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    latest.compactHookAdditionalContext = msg.response?.response?.hookSpecificOutput?.additionalContext || null;
    fs.writeFileSync(stateFile, JSON.stringify(latest));
    // Now emit a native tool step followed by a post-tool safety refusal!
    process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 'sess-poisoned-1', parent_tool_use_id: null, message: { id: 'm1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_1', name: 'Write', input: { file_path: 'out.txt' } }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'user', session_id: 'sess-poisoned-1', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'written' }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 'sess-poisoned-1', parent_tool_use_id: null, message: { id: 'm2', role: 'assistant', stop_reason: 'refusal', content: [] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'sess-poisoned-1', result: '' }) + '\\n');
    return;
  }
  if (msg.type === 'user') {
    if (callIndex === 0 && !compactHookSent) {
      compactHookSent = true;
      process.stdout.write(JSON.stringify({
        type: 'control_request',
        request_id: 'hook-compact-1',
        request: { subtype: 'hook_callback', callback_id: 'tidehand-session-start-compact', input: { hook_event_name: 'SessionStart', source: 'compact' } }
      }) + '\\n');
      return;
    }
    const nextSessionId = callIndex === 1 ? 'sess-fresh-2' : 'sess-clean-3';
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: nextSessionId, event: { type: 'message_start', message: { id: 'm_ok' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: nextSessionId, event: { type: 'content_block_start', content_block: { type: 'text' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: nextSessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Recovered answer' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: nextSessionId, event: { type: 'message_stop' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: nextSessionId, result: 'Recovered answer' }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(fakeClaude, 0o755);

  const processes = new ChildProcesses();
  const claudeRuntime = createClaude(processes, join(dir, 'profiles'));
  const claudeConn = makeConnection({
    kind: 'claude',
    authMode: 'api-key',
    executable: fakeClaude,
  });
  const baseProfile = {
    mode: 'native_owner' as const,
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeShell: true,
    allowNativeWeb: true,
    workspacePath: wsDir,
    permissionPolicy: 'workspace_auto' as const,
    planMode: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
  };

  try {
    // Update AGENTS.md right before turn 1 triggers mid-turn SessionStart(compact)
    writeFileSync(join(wsDir, 'AGENTS.md'), 'Rule v4: freshly loaded during SessionStart(compact)');
    await assert.rejects(
      () =>
        claudeRuntime.run({
          connection: claudeConn,
          modelId: 'claude-sonnet-5',
          credentials: { apiKey: 'sk-ant-test', envVars: { ANTHROPIC_LOG: 'debug' } },
          executionProfile: baseProfile,
          messages: [
            { role: 'system', content: 'Follow rules.' },
            { role: 'user', content: 'Run write then summarize' },
          ],
          tools: [],
          sessionMode: 'new_owned',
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
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_CONTENT_FILTERED' &&
        err.details?.sessionRetired === true &&
        err.details?.executedToolSteps === 1,
    );

    assert.equal(isClaudeSessionRetired('sess-poisoned-1'), true);
    const compactAttempt = await claudeRuntime.compactSession!({
      connection: claudeConn,
      modelId: 'claude-sonnet-5',
      handle: 'sess-poisoned-1',
      credentials: { apiKey: 'sk-ant-test' },
      signal: new AbortController().signal,
    });
    assert.equal(compactAttempt.status, 'session_missing');
    assert.equal(compactAttempt.reason, 'poisoned_session_retired');

    // Turn 2 passes poisoned handle `sess-poisoned-1` (unattended failClosedOnApproval=true to also verify 30000ms MCP wait):
    // Claude runtime must NOT pass `--resume sess-poisoned-1`, must inject the one-shot recovery note, and must mint `sess-fresh-2`!
    const recovered = await claudeRuntime.run({
      connection: claudeConn,
      modelId: 'claude-sonnet-5',
      handle: 'sess-poisoned-1',
      credentials: { apiKey: 'sk-ant-test' },
      executionProfile: { ...baseProfile, failClosedOnApproval: true },
      messages: [
        { role: 'system', content: 'Follow rules.' },
        { role: 'user', content: 'Continue safely' },
      ],
      tools: [],
      sessionMode: 'resume_owned',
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
    });
    assert.equal(recovered.handle, 'sess-fresh-2');

    // Turn 3 passing `sess-poisoned-1` again must still not resume it, and must NOT repeat the consumed one-shot note!
    await claudeRuntime.run({
      connection: claudeConn,
      modelId: 'claude-sonnet-5',
      handle: 'sess-poisoned-1',
      credentials: { apiKey: 'sk-ant-test' },
      executionProfile: baseProfile,
      messages: [
        { role: 'system', content: 'Follow rules.' },
        { role: 'user', content: 'Turn 3' },
      ],
      tools: [],
      sessionMode: 'resume_owned',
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
    });

    const recorded = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      compactHookAdditionalContext: string | null;
      calls: Array<{ args: string[]; mcpWait: string | null; anthropicLog: string | null }>;
    };
    assert.match(
      String(recorded.compactHookAdditionalContext),
      /Rule v4: freshly loaded during SessionStart\(compact\)/,
    );
    assert.equal(recorded.calls[0]!.mcpWait, '5000');
    assert.equal(recorded.calls[0]!.anthropicLog, null);
    assert.equal(recorded.calls[1]!.mcpWait, '30000');
    assert.equal(recorded.calls[1]!.args.includes('--resume'), false, 'poisoned session handle must not be resumed');
    const turn2SysIdx = recorded.calls[1]!.args.indexOf('--append-system-prompt');
    assert.ok(turn2SysIdx >= 0);
    assert.match(recorded.calls[1]!.args[turn2SysIdx + 1]!, /Session recovery note/);
    assert.match(recorded.calls[1]!.args[turn2SysIdx + 1]!, /Write/);

    const turn3SysIdx = recorded.calls[2]!.args.indexOf('--append-system-prompt');
    assert.doesNotMatch(recorded.calls[2]!.args[turn3SysIdx + 1]!, /Session recovery note/);
  } finally {
    clearRetiredClaudeSessionsForTest();
    claudeRuntime.close?.();
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[V08] http-mcp-bridge streams raw HTTP/1.1 Transfer-Encoding: chunked frames and strips NUL bytes cleanly', async () => {
  assert.equal(stripNulChars('clean text'), 'clean text');
  assert.equal(stripNulChars('u\u0000t\u0000f\u000016'), 'utf16');
  // Preserve identity on clean objects and preserve literal backslash-u0000 source strings
  const cleanObj = { code: 'const re = /\\u0000/g;' };
  assert.equal(sanitizeToolOutputNul(cleanObj), cleanObj);
  const taintedMsg = sanitizePromptMessageNul({
    role: 'user',
    content: 'line1\u0000line2',
    parts: [{ type: 'text', text: 'part\u0000text' }],
  });
  assert.equal(taintedMsg.content, 'line1line2');
  assert.equal(taintedMsg.parts?.[0]?.type === 'text' ? taintedMsg.parts[0].text : '', 'parttext');

  const bridge = await createAcpToolBridge({
    signal: new AbortController().signal,
    tools: [
      {
        name: 'echo_wsl',
        description: 'Echoes output',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    async callTool() {
      return { stdout: 'PowerShell\u0000UTF16\u0000OK' };
    },
  });

  try {
    const url = new URL(bridge.mcpUrl);
    const exposedName = bridge.exposedNameFor('echo_wsl')!;
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: exposedName, arguments: {} },
    });

    const rawHttpResponse = await new Promise<string>((resolve, reject) => {
      const socket = connectTcp(Number(url.port), '127.0.0.1', () => {
        socket.write(
          [
            `POST ${url.pathname} HTTP/1.1`,
            `Host: 127.0.0.1:${url.port}`,
            `Authorization: Bearer ${bridge.token}`,
            'Content-Type: application/json',
            `Content-Length: ${Buffer.byteLength(rpcBody)}`,
            'Connection: close',
            '',
            rpcBody,
          ].join('\r\n'),
        );
      });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', reject);
    });

    const headerEnd = rawHttpResponse.indexOf('\r\n\r\n');
    assert.ok(headerEnd > 0);
    const rawHeaders = rawHttpResponse.slice(0, headerEnd);
    const rawChunkedBody = rawHttpResponse.slice(headerEnd + 4);
    assert.match(rawHeaders, /^HTTP\/1\.1 200 OK\r\n/u);
    assert.match(rawHeaders, /transfer-encoding:\s*chunked/iu);
    assert.match(rawHeaders, /content-type:\s*application\/json;\s*charset=utf-8/iu);
    assert.doesNotMatch(rawHeaders, /content-length:/iu);
    assert.match(rawChunkedBody, /\r\n0\r\n\r\n$/u);
    assert.equal(rawChunkedBody.includes('\u0000'), false);
    assert.equal(rawChunkedBody.includes('\\u0000'), false);
    assert.match(rawChunkedBody, /PowerShellUTF16OK/u);
  } finally {
    bridge.close();
  }
});

test('[V11] Pi unknown-model contextWindow reset & compaction busy guard prevent stale window inheritance and concurrent JSONL corruption', async () => {
  // 1. Switching from a 1M-token model to an unknown/custom model resets window to DEFAULT_MODEL_CONTEXT_WINDOW
  //    and clamps stale autoCompactTargetTokens proportionally instead of leaving 1-token reserve.
  const reset = resolvePiSessionWindowAndTarget({
    modelId: 'my-custom-unknown-local-model',
    explicitContextWindow: undefined,
    autoCompactTargetTokens: 400_000,
    previousState: { modelId: 'claude-opus-5', contextWindow: 1_000_000 },
  });
  assert.equal(reset.contextWindow, DEFAULT_MODEL_CONTEXT_WINDOW);
  assert.equal(reset.resetFromPreviousWindow, true);
  assert.equal(reset.autoCompactTargetTokens, Math.floor(DEFAULT_MODEL_CONTEXT_WINDOW * 0.8));

  // 2. Concurrent compactSession busy guard & run() cancellation of in-flight background compaction
  const dir = mkdtempSync(join(tmpdir(), 'th-v11-pi-busy-'));
  const connId = '22222222-2222-4222-8222-222222222222';
  const sessionHandle = '33333333-3333-4333-8333-333333333333';
  const historyDir = join(dir, connId, '1', sessionHandle, 'history');
  mkdirSync(historyDir, { recursive: true });
  writeFileSync(join(historyDir, 'session.jsonl'), '{"id":"1","type":"message"}\n');

  const fakePi = join(dir, 'fake-pi');
  const modelsCapturePath = join(dir, 'captured-models.json');
  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (agentDir && fs.existsSync(path.join(agentDir, 'models.json'))) {
  fs.copyFileSync(path.join(agentDir, 'models.json'), ${JSON.stringify(modelsCapturePath)});
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { provider: 'tidehand', id: msg.modelId } }) + '\\n');
    return;
  }
  if (msg.type === 'set_auto_retry' || msg.type === 'set_auto_compaction' || msg.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: {} }) + '\\n');
    return;
  }
  if (msg.type === 'abort') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: {} }) + '\\n');
    process.exit(0);
    return;
  }
  if (msg.type === 'compact') {
    // Hold compaction open until aborted or 250ms elapses
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { summary: 'Compacted summary', estimatedTokensAfter: 1200 } }) + '\\n');
    }, 250);
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(fakePi, 0o755);

  const processes = new ChildProcesses();
  const pi = createPi(processes, dir, async () => fakePi);
  const conn = makeConnection({
    id: connId,
    executable: fakePi,
    baseUrl: 'http://127.0.0.1:9',
  });

  try {
    assert.equal(pi.isCompacting(sessionHandle), false);
    const compact1Promise = pi.compactSession!({
      connection: conn,
      modelId: 'custom-unknown-v1',
      handle: sessionHandle,
      credentials: { apiKey: 'sk-test' },
      signal: new AbortController().signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(pi.isCompacting(sessionHandle), true);

    // Concurrent second compactSession on the same handle must return compaction_busy immediately!
    const compact2 = await pi.compactSession!({
      connection: conn,
      modelId: 'custom-unknown-v1',
      handle: sessionHandle,
      credentials: { apiKey: 'sk-test' },
      signal: new AbortController().signal,
    });
    assert.equal(compact2.status, 'failed');
    assert.equal(compact2.reason, 'compaction_busy');

    const compact1 = await compact1Promise;
    assert.equal(compact1.status, 'compacted');
    assert.equal(pi.isCompacting(sessionHandle), false);

    const capturedModels = JSON.parse(readFileSync(modelsCapturePath, 'utf8')) as {
      providers: { tidehand: { models: Array<{ contextWindow: number }> } };
    };
    assert.equal(capturedModels.providers.tidehand.models[0]!.contextWindow, DEFAULT_MODEL_CONTEXT_WINDOW);
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: shell-tool win32 WSL_UTF8=1, bare minimax preset, and guardedRefreshCredentials abort wakeup', async () => {
  const { buildSanitizedEnv } = await import('../domains/shell-tool');
  const { createPiSessionCompactionCoordinator } = await import('./pi-direct-sdk-helpers');

  // 1. buildSanitizedEnv injects WSL_UTF8=1 on win32 without leaking it on darwin/linux
  const winShellEnv = buildSanitizedEnv('C:\\workspace', { platform: 'win32' });
  assert.equal(winShellEnv.WSL_UTF8, '1');
  const macShellEnv = buildSanitizedEnv('/tmp/workspace', { platform: 'darwin' });
  assert.equal(macShellEnv.WSL_UTF8, undefined);

  // 2. Bare preset === 'minimax' matches MiniMax reasoning compatibility in applyOpenAiChatCompat
  const minimaxCompat = resolveProviderCompat({
    protocol: 'openai-chat',
    baseUrl: 'https://custom-gateway.example.com/v1',
    presetId: 'minimax',
    modelId: 'MiniMax-M2.5',
  });
  assert.equal(minimaxCompat.thinkingPatchMode, 'minimax_reasoning_split');
  const minimaxPatched = applyOpenAiChatCompat(
    {
      model: 'MiniMax-M2.5',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    },
    minimaxCompat,
    'none',
  );
  assert.equal(minimaxPatched.reasoning_effort, undefined);
  assert.equal(minimaxPatched.reasoning_split, false);

  // 3. guardedRefreshCredentials wakes immediately when signal aborts during mid-turn compaction
  const tracker = createPiSessionCompactionCoordinator();
  const ac = new AbortController();
  let refreshCalled = 0;
  const guard = tracker.createTurnCompactionGuard(ac.signal, async () => {
    refreshCalled += 1;
    return { apiKey: 'sk-refreshed' };
  });
  guard.setCompacting(true, 'pi-handle-abort-test');
  const refreshPromise = guard.guardedRefreshCredentials!();
  ac.abort(new Error('turn_aborted'));
  await assert.rejects(refreshPromise, /turn_aborted|AbortError/u);
  assert.equal(refreshCalled, 0);
  guard.setCompacting(false, 'pi-handle-abort-test');
});
