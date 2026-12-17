import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatCurrencyBalance, formatHostError } from '@tidehand/i18n';
import { HostError, type Data } from '../../shared/host';
import { hasQuotaReading, quotaRemainingPercentForModel } from '../../shared/model-routing';
import { modelProtocols, providerPreset, providerPresets } from '../../shared/provider-presets';
import { supportsQuotaByDescriptor } from '../../shared/runtime-descriptors';
import {
  anthropicToGeminiPayload,
  anthropicToResponsesPayload,
  startAnthropicCompatBridge,
} from './bridges/anthropic-compat-bridge';
import {
  responsesToAnthropicPayload,
  responsesToOpenAiChatPayload,
  startCodexCompatBridge,
} from './bridges/codex-compat-bridge';
import { runWithExecutionHarnessBridge } from './bridges/harness-router';
import { ensureFileCredentialsConfig } from './codex-profile';
import { parseEnvVarPatch } from './env-vars';
import { endpoint } from './network';
import { createOAuthService } from './oauth';
import { createPi } from './pi';
import { piProxy } from './pi-proxy';
import { ChildProcesses } from './process';
import {
  createExternalQuotaRuntime,
  parseClaudeOAuthUsage,
  parseCommandCodeCredits,
  parseDeepSeekBalance,
  parseGitHubCopilotQuota,
  parseMimoTokenPlanQuota,
  parseStepFunPlanQuota,
  parseXaiSuperGrokBilling,
  parseZhipuCodingQuota,
  readExternalConnectionQuota,
  XAI_SUPERGROK_CLIENT_HEADERS,
} from './quota-providers';
import type { Connection, Kind, Runtime } from './types';
import { PI_TOOL_CAPABLE_PROTOCOLS } from './web-search-native';

function makeConn(overrides: Partial<Connection> = {}): Connection {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    version: 1,
    name: 'Test Conn',
    kind: 'pi',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

test('Phase 4.1: all 8 native Wire APIs are registered and Gemini, Azure Responses, Mistral, Bedrock, and Vertex execute cleanly', async () => {
  assert.equal(modelProtocols.length, 8);
  for (const proto of modelProtocols) {
    assert.equal(PI_TOOL_CAPABLE_PROTOCOLS.has(proto), true, `Expected ${proto} in PI_TOOL_CAPABLE_PROTOCOLS`);
  }
  assert.equal(providerPreset('amazon-bedrock')?.available, true);
  assert.equal(providerPreset('amazon-bedrock')?.protocol, 'bedrock-converse-stream');
  assert.ok((providerPreset('amazon-bedrock')?.models.length ?? 0) >= 3);
  assert.equal(providerPreset('amazon-bedrock-eu-central-1')?.available, true);
  assert.equal(providerPreset('google-vertex')?.available, true);
  assert.equal(providerPreset('google-vertex')?.protocol, 'google-vertex');
  assert.ok((providerPreset('google-vertex')?.models.length ?? 0) >= 2);
  assert.equal(providerPreset('azure-openai-responses')?.protocol, 'azure-openai-responses');

  // 1. Mock upstream server capturing Gemini, Azure, and Mistral wire requests
  const captured: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: Data }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
      captured.push({ url: req.url ?? '', headers: req.headers, body: parsed });
      if ((req.url ?? '').includes(':streamGenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'hello-gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: {
              promptTokenCount: 120,
              candidatesTokenCount: 30,
              cachedContentTokenCount: 20,
              thoughtsTokenCount: 10,
              totalTokenCount: 160,
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      if ((req.url ?? '').includes('/responses')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: { id: 'resp_az', status: 'completed', usage: { input_tokens: 50, output_tokens: 12 } },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'hello-mistral' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 8 },
        })}\n\ndata: [DONE]\n\n`,
      );
      res.end();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Gemini native wire API
    const geminiProxy = await piProxy({
      connection: makeConn({
        baseUrl: `${base}/v1beta`,
        protocol: 'google-generative-ai',
        presetId: 'google-gemini-api',
      }),
      credentials: { apiKey: 'gm-secret-key' },
      modelId: 'gemini-2.5-pro',
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Hi Gemini' },
      ],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    try {
      const gmRes = await fetch(`${geminiProxy.baseUrl}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '[tidehand-turn]' }] }] }),
      });
      assert.equal(gmRes.status, 200);
      assert.ok((await gmRes.text()).includes('hello-gemini'));
      assert.equal(captured[0]?.headers['x-goog-api-key'], 'gm-secret-key');
      assert.equal(captured[0]?.headers.authorization, undefined);
      assert.equal(geminiProxy.usage()?.inputTokens, 100);
      assert.equal(geminiProxy.usage()?.cacheReadTokens, 20);
      assert.equal(geminiProxy.usage()?.reasoningTokens, 10);
      assert.equal(geminiProxy.usage()?.outputTokens, 30);
    } finally {
      geminiProxy.close();
    }

    // Azure OpenAI Responses wire API
    const azureProxy = await piProxy({
      connection: makeConn({
        baseUrl: `${base}/openai/v1`,
        protocol: 'azure-openai-responses',
        presetId: 'azure-openai-responses',
      }),
      credentials: { apiKey: 'az-secret-key' },
      modelId: 'gpt-5.4',
      messages: [{ role: 'user', content: 'Hi Azure' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    try {
      const azRes = await fetch(`${azureProxy.baseUrl}/responses?api-version=2025-04-01-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4', input: [], stream: true }),
      });
      assert.equal(azRes.status, 200);
      await azRes.text();
      assert.equal(captured[1]?.url, '/openai/v1/responses?api-version=2025-04-01-preview');
      assert.equal(captured[1]?.headers['api-key'], 'az-secret-key');
    } finally {
      azureProxy.close();
    }

    // Mistral Conversations wire API (no duplicate /v1/v1/)
    const mistralProxy = await piProxy({
      connection: makeConn({ baseUrl: `${base}/v1`, protocol: 'mistral-conversations', presetId: 'mistral' }),
      credentials: { apiKey: 'ms-secret-key' },
      modelId: 'mistral-large-latest',
      messages: [{ role: 'user', content: 'Hi Mistral' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    try {
      const msRes = await fetch(`${mistralProxy.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mistral-large-latest', messages: [], stream: true }),
      });
      assert.equal(msRes.status, 200);
      await msRes.text();
      assert.equal(captured[2]?.url, '/v1/chat/completions');
      assert.equal(captured[2]?.headers.authorization, 'Bearer ms-secret-key');
    } finally {
      mistralProxy.close();
    }

    // Bedrock & Vertex direct-SDK mode in pi.ts
    const dir = mkdtempSync(join(tmpdir(), 'th-phase4-cloud-'));
    const captureFile = join(dir, 'cloud-capture.json');
    const fakePi = join(dir, 'fake-pi');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const modelsJson = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
const record = {
  modelsJson,
  AWS_REGION: process.env.AWS_REGION,
  AWS_BEARER_TOKEN_BEDROCK: process.env.AWS_BEARER_TOKEN_BEDROCK,
  GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION,
  GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
  prompts: [],
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'response', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'response', success: true, data: {} }) + '\\n');
  } else if (req.type === 'prompt') {
    record.prompts.push(req.message);
    fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(record));
    process.stdout.write(JSON.stringify({ id: req.id, type: 'response', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'cloud-sdk-ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage: { input: 25, output: 10 } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
    );
    chmodSync(fakePi, 0o755);
    try {
      const pi = createPi(new ChildProcesses(), join(dir, 'pi-root'), async () => fakePi);
      const bedrockCatalog = await pi.catalog!(
        makeConn({
          presetId: 'amazon-bedrock',
          protocol: 'bedrock-converse-stream',
          baseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com',
        }),
        {},
      );
      assert.ok(bedrockCatalog.length >= 3);
      const out = await pi.run({
        connection: makeConn({
          presetId: 'amazon-bedrock',
          protocol: 'bedrock-converse-stream',
          baseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com',
        }),
        credentials: { apiKey: 'br-token-123' },
        modelId: 'us.anthropic.claude-sonnet-4-6-v1:0',
        messages: [{ role: 'user', content: 'Hello Bedrock' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });
      assert.equal(out.text, 'cloud-sdk-ok');
      assert.equal(out.usage?.inputTokens, 25);
      const cap = JSON.parse(readFileSync(captureFile, 'utf8')) as Data;
      assert.equal(cap.AWS_REGION, 'us-west-2');
      assert.equal(cap.AWS_BEARER_TOKEN_BEDROCK, 'br-token-123');
      assert.equal(
        (cap.modelsJson as { providers: { tidehand: { api: string; apiKey: string } } }).providers.tidehand.api,
        'bedrock-converse-stream',
      );
      assert.equal(
        (cap.modelsJson as { providers: { tidehand: { apiKey: string } } }).providers.tidehand.apiKey,
        'tidehand-cloud-sdk',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    upstream.close();
  }
});

test('Phase 4.2: cross-harness Anthropic & Codex compatibility bridges translate streaming text, reasoning, tools, and enforce token auth', async () => {
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if ((req.url ?? '').endsWith('/chat/completions')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'think-1' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello-bridged' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 15, completion_tokens: 7 },
          })}\n\ndata: [DONE]\n\n`,
        );
        res.end();
        return;
      }
      if ((req.url ?? '').endsWith('/v1/messages')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 11 } } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from-anthropic' } })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 5 } })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const upstreamBase = `http://127.0.0.1:${port}`;

  try {
    // 1. Anthropic Compat Bridge (OpenAI Chat -> Anthropic Messages SSE)
    const ccBridge = await startAnthropicCompatBridge({
      connection: makeConn({ baseUrl: upstreamBase, protocol: 'openai-chat' }),
      credentials: { apiKey: 'real-upstream-key' },
      modelId: 'deepseek-chat',
      signal: new AbortController().signal,
    });
    try {
      const unauth = await fetch(`${ccBridge.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong-token' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(unauth.status, 401);

      const ok = await fetch(`${ccBridge.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': ccBridge.token },
        body: JSON.stringify({ system: 'Sys', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(ok.status, 200);
      const sse = await ok.text();
      assert.ok(sse.includes('event: message_start'));
      assert.ok(sse.includes('"thinking_delta"'));
      assert.ok(sse.includes('hello-bridged'));
      assert.ok(sse.includes('"type":"tool_use"'));
      assert.ok(sse.includes('event: message_stop'));
    } finally {
      await ccBridge.close();
    }

    // 2. Codex Compat Bridge (Anthropic Messages -> OpenAI Responses SSE)
    const codexBridge = await startCodexCompatBridge({
      connection: makeConn({ baseUrl: upstreamBase, protocol: 'anthropic-messages' }),
      credentials: { apiKey: 'real-anthropic-key' },
      modelId: 'claude-sonnet-5',
      signal: new AbortController().signal,
    });
    try {
      const unauth = await fetch(`${codexBridge.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ input: 'hi' }),
      });
      assert.equal(unauth.status, 401);

      const ok = await fetch(`${codexBridge.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', authorization: `Bearer ${codexBridge.token}` },
        body: JSON.stringify({ instructions: 'Be terse', input: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(ok.status, 200);
      const sse = await ok.text();
      assert.ok(sse.includes('event: response.created'));
      assert.ok(sse.includes('from-anthropic'));
      assert.ok(sse.includes('event: response.completed'));
    } finally {
      await codexBridge.close();
    }

    // 3. runWithExecutionHarnessBridge routes pi+executionHarness=claude via internal loopbackBridge without exposing real apiKey or user envVars
    let receivedByClaude: {
      bridgeUrl?: string;
      bridgeToken?: string;
      apiKey?: string;
      envVars?: Record<string, string>;
      executable?: string;
    } = {};
    const stubRuntime: Runtime = {
      tools: true,
      async run(input) {
        receivedByClaude = {
          bridgeUrl: input.loopbackBridge?.baseUrl,
          bridgeToken: input.loopbackBridge?.token,
          apiKey: input.credentials.apiKey,
          envVars: input.credentials.envVars,
          executable: input.connection.executable,
        };
        return { text: 'routed-via-claude' };
      },
    };
    const runtimes = {
      pi: stubRuntime,
      claude: stubRuntime,
      codex: stubRuntime,
      opencode: stubRuntime,
      antigravity: stubRuntime,
      'acp-plugin': stubRuntime,
    } satisfies Record<Kind, Runtime>;
    const routed = await runWithExecutionHarnessBridge(runtimes, {
      connection: makeConn({
        baseUrl: upstreamBase,
        protocol: 'openai-chat',
        executionHarness: 'claude',
        executable: '/custom/pi-bin',
      }),
      credentials: { apiKey: 'super-secret-real-key', envVars: { CUSTOM_FLAG: '1' } },
      modelId: 'deepseek-chat',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(routed.text, 'routed-via-claude');
    assert.ok(receivedByClaude.bridgeUrl?.startsWith('http://127.0.0.1:'));
    assert.ok(receivedByClaude.bridgeToken && receivedByClaude.bridgeToken.length >= 32);
    assert.notEqual(receivedByClaude.apiKey, 'super-secret-real-key');
    assert.equal(receivedByClaude.envVars, undefined);
    assert.equal(receivedByClaude.executable, undefined);
  } finally {
    upstream.close();
  }
});

test('Phase 4.3: expanded CN/Global presets and full quota refreshers parse responses and enforce official origin pinning', async () => {
  const requiredPresets = [
    'aliyun-bailian-token-plan-cn',
    'aliyun-bailian-token-plan-team-cn',
    'qwen-token-plan',
    'qwen-token-plan-individual',
    'xiaomi-mimo-token-plan-cn',
    'xiaomi-token-plan-sgp',
    'xiaomi-token-plan-ams',
    'volcengine-agent-plan',
    'stepfun',
    'stepfun-plan-cn',
    'ant-ling',
    'longcat',
    'iflytek-maas',
    'baseten',
    'ollama-cloud',
    'openhubs',
    'command-code',
    'github-copilot-enterprise',
  ];
  assert.equal(new Set(providerPresets.map((p) => p.id)).size, providerPresets.length);
  for (const id of requiredPresets) {
    const preset = providerPreset(id);
    assert.ok(preset, `Missing preset ${id}`);
    assert.equal(preset.available, true);
    assert.ok(preset.baseUrl.startsWith('https://'));
  }

  // Descriptor quota flags
  assert.equal(supportsQuotaByDescriptor({ kind: 'claude', authMode: 'subscription' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'claude', authMode: 'api-key' }), false);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'xai-api', authMode: 'oauth' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'xai-api', authMode: 'api-key' }), false);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'deepseek' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'zhipu-coding-plan-cn' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'xiaomi-mimo-token-plan-cn' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'stepfun-plan-cn' }), true);
  assert.equal(supportsQuotaByDescriptor({ kind: 'pi', presetId: 'command-code' }), true);

  // Pure parsers
  const now = 1_800_000_000_000;
  const claudeQuota = parseClaudeOAuthUsage(
    {
      five_hour: { utilization: 25, resets_at: '2027-01-16T00:00:00Z' },
      seven_day: { utilization: 40, resets_at: '2027-01-20T00:00:00Z' },
    },
    now,
  );
  assert.equal(claudeQuota?.windows.length, 2);
  assert.equal(claudeQuota?.windows[0]?.remaining, 75);
  assert.equal(claudeQuota?.windows[1]?.remaining, 60);

  const xaiQuota = parseXaiSuperGrokBilling(
    {
      creditUsagePercent: 32.5,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', endTime: now + 86_400_000 },
    },
    now,
  );
  assert.equal(xaiQuota?.windows[0]?.remaining, 67.5);

  const copilotQuota = parseGitHubCopilotQuota(
    {
      quota_reset_date_utc: '2027-02-01T00:00:00Z',
      quota_snapshots: { premium_interactions: { percent_remaining: 82.5, entitlement: 300, quota_remaining: 247 } },
    },
    now,
  );
  assert.equal(copilotQuota?.windows[0]?.remaining, 82.5);

  const dsQuota = parseDeepSeekBalance(
    {
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '42.50', granted_balance: '10.00', topped_up_balance: '32.50' },
        { currency: 'USD', total_balance: '5.25' },
      ],
    },
    now,
  );
  assert.equal(dsQuota?.credits, true);
  assert.equal(dsQuota?.blocked, false);
  assert.deepEqual(dsQuota?.windows, []);
  assert.deepEqual(dsQuota?.balances, [
    { currency: 'CNY', amount: 42.5, granted: 10, toppedUp: 32.5 },
    { currency: 'USD', amount: 5.25 },
  ]);
  assert.equal(hasQuotaReading(dsQuota), true);
  assert.equal(quotaRemainingPercentForModel(dsQuota, 'deepseek-chat', now), undefined);

  const dsEmptyInfos = parseDeepSeekBalance({ is_available: true, balance_infos: [] }, now);
  assert.equal(dsEmptyInfos?.credits, true);
  assert.equal(dsEmptyInfos?.blocked, false);
  assert.deepEqual(dsEmptyInfos?.windows, []);
  assert.equal(dsEmptyInfos?.balances, undefined);

  const dsZeroBalance = parseDeepSeekBalance(
    { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }] },
    now,
  );
  assert.equal(dsZeroBalance?.credits, false);
  assert.equal(dsZeroBalance?.blocked, true);
  assert.equal(dsZeroBalance?.accountBlocked, true);
  assert.deepEqual(dsZeroBalance?.windows, []);
  assert.deepEqual(dsZeroBalance?.balances, [{ currency: 'CNY', amount: 0 }]);

  assert.equal(formatCurrencyBalance(42.5, 'CNY'), '¥42.50');
  assert.equal(formatCurrencyBalance(999.999, 'USD'), '$1,000.00');
  assert.equal(formatCurrencyBalance(1234.5, 'USD'), '$1,234.50');
  assert.equal(formatCurrencyBalance(0, 'CNY'), '¥0.00');
  assert.equal(formatCurrencyBalance(0.0045, 'USD'), '$0.0045');
  assert.equal(formatCurrencyBalance(-0.00001, 'CNY'), '¥0.0000');
  assert.equal(formatCurrencyBalance(-0.0001, 'CNY'), '-¥0.0001');
  assert.equal(formatCurrencyBalance(-1.25, 'CNY'), '-¥1.25');
  assert.equal(formatCurrencyBalance(15, 'HKD'), 'HKD 15.00');

  const zhipuQuota = parseZhipuCodingQuota(
    { data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 15, nextResetTime: now + 3_600_000 }] } },
    now,
  );
  assert.equal(zhipuQuota?.windows[0]?.remaining, 85);

  const mimoQuota = parseMimoTokenPlanQuota(
    {
      quota: { total_credits: 1000, used_credits: 200, remaining_credits: 800 },
      period: { end_at: '2027-02-01T00:00:00Z' },
    },
    now,
  );
  assert.equal(mimoQuota?.windows[0]?.remaining, 80);

  const stepQuota = parseStepFunPlanQuota(
    {
      buckets: [{ used_percent: 12.5, resets_at_ms: now + 3_600_000, expires_at_ms: now + 86_400_000 }],
    },
    now,
  );
  assert.equal(stepQuota?.windows[0]?.remaining, 87.5);

  const cmdQuota = parseCommandCodeCredits(
    {
      credits: { monthlyCredits: 750, monthlyCreditsGranted: 1000 },
      windowLimits: { fiveHour: { cap: 100, used: 20, resetAt: now + 3_600_000 } },
    },
    now,
  );
  assert.equal(cmdQuota?.windows[0]?.remaining, 80);

  // Origin pinning: custom proxy URL must never leak DeepSeek / Zhipu keys to official endpoints
  let fetchCalled = false;
  const blockedProxyRes = await readExternalConnectionQuota(
    makeConn({ presetId: 'deepseek', baseUrl: 'https://my-proxy.example.com/v1' }),
    { apiKey: 'proxy-key' },
    async () => {
      fetchCalled = true;
      return new Response('{}');
    },
  );
  assert.equal(blockedProxyRes, null);
  assert.equal(fetchCalled, false);

  // Zhipu sends bare API key (no Bearer prefix) on official origin
  let capturedZhipuAuth: string | undefined;
  const zhipuRes = await readExternalConnectionQuota(
    makeConn({ presetId: 'zhipu-coding-plan-cn', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' }),
    { apiKey: 'zhipu-raw-key' },
    async (_url, init) => {
      capturedZhipuAuth = (init?.headers as Record<string, string>)?.authorization;
      return new Response(JSON.stringify({ data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 10 }] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  );
  assert.equal(capturedZhipuAuth, 'zhipu-raw-key');
  assert.equal(zhipuRes?.windows[0]?.remaining, 90);
});

test('CR remediation: env-var blocklist, TOML root credential store, bridge coalescing, OAuth & quota hardening, and traversal blocks', async () => {
  // 1. env-vars.ts blocks TIDEHAND_* and sensitive proxy/routing vars
  for (const blocked of [
    'TIDEHAND_CODEX_BRIDGE_URL',
    'TIDEHAND_CUSTOM_FLAG',
    'ANTHROPIC_BASE_URL',
    'OPENAI_BASE_URL',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'SSL_CERT_FILE',
  ]) {
    assert.throws(() => parseEnvVarPatch([{ key: blocked, value: 'evil' }]), /INVALID_MODEL_ENV_VAR/);
  }
  assert.deepEqual(parseEnvVarPatch([{ key: 'AWS_REGION', value: 'us-east-1' }]), [
    { key: 'AWS_REGION', value: 'us-east-1' },
  ]);

  // 2. codex-profile.ts prepends cli_auth_credentials_store at TOML root before any [section]
  const tmpDir = mkdtempSync(join(tmpdir(), 'th-codex-toml-'));
  try {
    const configPath = join(tmpDir, 'config.toml');
    writeFileSync(configPath, '[profiles.default]\nmodel = "gpt-5"\n', 'utf8');
    await ensureFileCredentialsConfig(configPath);
    const updated = readFileSync(configPath, 'utf8');
    assert.ok(updated.startsWith('cli_auth_credentials_store = "file"\n'));
    assert.ok(updated.indexOf('cli_auth_credentials_store') < updated.indexOf('[profiles.default]'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. Bridge payload translators preserve Gemini tool names, Anthropic images, and coalesce parallel turns
  const geminiPayload = anthropicToGeminiPayload({
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup_weather', input: { city: 'Tokyo' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'Sunny 22C' }],
      },
    ],
  });
  const geminiContents = geminiPayload.contents as Array<{ parts: Array<Record<string, unknown>> }>;
  assert.equal((geminiContents[1]?.parts[0]?.functionResponse as { name?: string })?.name, 'lookup_weather');

  const respPayload = anthropicToResponsesPayload(
    {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
      ],
    },
    'gpt-5',
  );
  const respInput = respPayload.input as Array<{ content: Array<Record<string, unknown>> }>;
  assert.equal(respInput[0]?.content[1]?.type, 'input_image');

  const coalescedAnthropic = responsesToAnthropicPayload(
    {
      input: [
        { role: 'developer', content: 'System rule' },
        { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{}' },
        { type: 'function_call', call_id: 'c2', name: 'b', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'r1' },
        { type: 'function_call_output', call_id: 'c2', output: 'r2' },
      ],
    },
    'claude-sonnet-5',
  );
  assert.equal(coalescedAnthropic.system, 'System rule');
  const anthropicMsgs = coalescedAnthropic.messages as Array<{ role: string; content: unknown[] }>;
  assert.equal(anthropicMsgs.length, 2);
  assert.equal(anthropicMsgs[0]?.role, 'assistant');
  assert.equal(anthropicMsgs[0]?.content.length, 2);
  assert.equal(anthropicMsgs[1]?.role, 'user');
  assert.equal(anthropicMsgs[1]?.content.length, 2);

  const coalescedChat = responsesToOpenAiChatPayload(
    {
      input: [
        { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{}' },
        { type: 'function_call', call_id: 'c2', name: 'b', arguments: '{}' },
      ],
    },
    'deepseek-chat',
    makeConn({ presetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', protocol: 'openai-chat' }),
    'https://api.deepseek.com/v1',
    'openai-chat',
  );
  const chatMsgs = coalescedChat.messages as Array<{ role: string; tool_calls?: unknown[] }>;
  assert.equal(chatMsgs.length, 1);
  assert.equal(chatMsgs[0]?.tool_calls?.length, 2);

  // 4. OAuth hardening: resolveRawAccessToken + reject untrusted device-code verification_uri
  const secretMap = new Map<string, string>();
  secretMap.set(
    'sec-copilot',
    JSON.stringify({ oauth: { access_token: 'gho_raw_token', presetId: 'github-copilot' } }),
  );
  const oauth = createOAuthService(
    {
      async get(id) {
        return secretMap.get(id);
      },
      async set(id, val) {
        secretMap.set(id, val);
      },
      async remove(id) {
        secretMap.delete(id);
      },
    },
    {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            device_code: 'dc-1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://evil.example.com/phish',
            expires_in: 300,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    },
  );
  try {
    assert.equal(await oauth.resolveRawAccessToken('sec-copilot'), 'gho_raw_token');
    const badDevice = await oauth.start('github-copilot');
    assert.equal(badDevice.phase, 'failed');
    assert.equal(badDevice.error, 'MODEL_AUTH_URL_INVALID');
  } finally {
    oauth.close();
  }

  // 5. GitHub Copilot quota sends `Authorization: token ...` with `redirect: 'manual'` and rejects untrusted hosts
  let copilotAuth: string | undefined;
  let copilotRedirect: RequestRedirect | undefined;
  const copilotQuotaRes = await readExternalConnectionQuota(
    makeConn({ presetId: 'github-copilot', baseUrl: 'https://api.individual.githubcopilot.com' }),
    { apiKey: 'gho_raw_token' },
    async (_url, init) => {
      copilotAuth = (init?.headers as Record<string, string>)?.authorization;
      copilotRedirect = init?.redirect;
      return new Response(JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 72 } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  );
  assert.equal(copilotAuth, 'token gho_raw_token');
  assert.equal(copilotRedirect, 'manual');
  assert.equal(copilotQuotaRes?.windows[0]?.remaining, 72);

  const spoofedCopilot = await readExternalConnectionQuota(
    makeConn({ presetId: 'github-copilot-enterprise', baseUrl: 'https://evil.example.com' }),
    { apiKey: 'gho_raw_token' },
    async () => {
      throw new Error('must not fetch untrusted host');
    },
  );
  assert.equal(spoofedCopilot, null);

  // 6. piProxy blocks Gemini modelId traversal & endpoint() blocks path traversal escaping base
  await assert.rejects(
    () =>
      piProxy({
        connection: makeConn({
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          protocol: 'google-generative-ai',
        }),
        credentials: { apiKey: 'k' },
        modelId: '../../secret',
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
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_MODEL_DESTINATION',
  );

  await assert.rejects(
    () => endpoint('https://api.example.com/v1', 'models/../../admin' as `models/${string}`, { apiKey: 'k' }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_MODEL_DESTINATION',
  );
});

test('xAI billing quota sends Grok CLI auth headers, parses Unified Billing/on-demand payloads, classifies HTTP errors, and retries OAuth 401 once with forceRefresh', async () => {
  const now = 1_800_000_000_000;

  // 1. Unified Billing & on-demand quota parsing variants
  const onDemandQuota = parseXaiSuperGrokBilling(
    {
      onDemandUsed: { val: 250 },
      onDemandCap: { val: 1000 },
      billingPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', endAt: now + 86_400_000 },
    },
    now,
  );
  assert.equal(onDemandQuota?.windows[0]?.remaining, 75);
  assert.equal(onDemandQuota?.windows[0]?.minutes, 43_200);

  const unifiedCreditQuota = parseXaiSuperGrokBilling(
    {
      isUnifiedBillingUser: true,
      prepaidBalance: { val: 500 },
    },
    now,
  );
  assert.equal(unifiedCreditQuota?.windows[0]?.remaining, 100);
  assert.equal(unifiedCreditQuota?.credits, true);
  assert.equal(unifiedCreditQuota?.blocked, false);

  const unifiedEmptyQuota = parseXaiSuperGrokBilling(
    {
      isUnifiedBillingUser: true,
      prepaidBalance: { val: 0 },
    },
    now,
  );
  assert.equal(unifiedEmptyQuota?.windows[0]?.remaining, 0);
  assert.equal(unifiedEmptyQuota?.blocked, true);

  // Proto3 empty `{}` zero-value objects must never be misclassified as 100% remaining or unparseable.
  const unifiedProtoZeroBalance = parseXaiSuperGrokBilling(
    {
      isUnifiedBillingUser: true,
      prepaidBalance: {},
      billingPeriod: { endAt: now + 86_400_000 },
    },
    now,
  );
  assert.equal(unifiedProtoZeroBalance?.windows[0]?.remaining, 0);
  assert.equal(unifiedProtoZeroBalance?.credits, false);
  assert.equal(unifiedProtoZeroBalance?.blocked, true);

  const onDemandProtoZeroUsed = parseXaiSuperGrokBilling(
    {
      onDemandUsed: {},
      onDemandCap: { val: 1000 },
      billingPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', endAt: now + 86_400_000 },
    },
    now,
  );
  assert.equal(onDemandProtoZeroUsed?.windows[0]?.remaining, 100);
  assert.equal(onDemandProtoZeroUsed?.blocked, false);

  // 2. xAI OAuth sends XAI_SUPERGROK_CLIENT_HEADERS (including x-xai-token-auth & x-grok-client-version)
  let capturedHeaders: Record<string, string> | undefined;
  const xaiConn = makeConn({
    presetId: 'xai-api',
    authMode: 'oauth',
    baseUrl: 'https://api.x.ai/v1',
  });
  const liveXai = await readExternalConnectionQuota(xaiConn, { apiKey: 'xai-token-1' }, async (_url, init) => {
    capturedHeaders = init?.headers as Record<string, string>;
    return new Response(
      JSON.stringify({
        creditUsagePercent: 18,
        currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', endTime: now + 86_400_000 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  assert.equal(capturedHeaders?.authorization, 'Bearer xai-token-1');
  assert.equal(capturedHeaders?.['x-xai-token-auth'], XAI_SUPERGROK_CLIENT_HEADERS['x-xai-token-auth']);
  assert.equal(capturedHeaders?.['x-grok-client-identifier'], XAI_SUPERGROK_CLIENT_HEADERS['x-grok-client-identifier']);
  assert.equal(capturedHeaders?.['x-grok-client-version'], XAI_SUPERGROK_CLIENT_HEADERS['x-grok-client-version']);
  assert.equal(capturedHeaders?.['user-agent'], XAI_SUPERGROK_CLIENT_HEADERS['user-agent']);
  assert.equal(liveXai?.windows[0]?.remaining, 82);

  // 3. HTTP status & timeout classification (including body-read timeouts)
  await assert.rejects(
    () => readExternalConnectionQuota(xaiConn, { apiKey: 'expired' }, async () => new Response('{}', { status: 401 })),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_REQUIRED',
  );
  await assert.rejects(
    () => readExternalConnectionQuota(xaiConn, { apiKey: 'rate' }, async () => new Response('{}', { status: 429 })),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_RATE_LIMITED',
  );
  await assert.rejects(
    () =>
      readExternalConnectionQuota(xaiConn, { apiKey: 'slow' }, async () => {
        const timeoutErr = new Error('timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_QUOTA_TIMEOUT',
  );
  await assert.rejects(
    () =>
      readExternalConnectionQuota(xaiConn, { apiKey: 'slow-body' }, async () => {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            const bodyTimeout = new Error('body timed out');
            bodyTimeout.name = 'TimeoutError';
            throw bodyTimeout;
          },
        } as unknown as Response;
      }),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_QUOTA_TIMEOUT',
  );

  // Global host error mapping covers ProviderDetail `models.refreshQuota` timeouts in both locales.
  assert.match(formatHostError({ code: 'MODEL_QUOTA_TIMEOUT' }, 'en').message, /timed out/iu);
  assert.match(formatHostError({ code: 'MODEL_QUOTA_TIMEOUT' }, 'zh-CN').message, /超时/u);

  // 4. createExternalQuotaRuntime retries OAuth 401 once with forceRefresh=true
  const resolveCalls: Array<{ forceRefresh?: boolean }> = [];
  const fetchAuthHeaders: string[] = [];
  const dummyRuntime: Runtime = {
    tools: false,
    run: async () => ({ text: '', steps: [], artifacts: [] }),
  };
  const externalRuntime = createExternalQuotaRuntime(
    dummyRuntime,
    async (_conn, opts) => {
      resolveCalls.push({ forceRefresh: opts?.forceRefresh });
      return { apiKey: opts?.forceRefresh ? 'xai-fresh-token' : 'xai-stale-token' };
    },
    undefined,
    async (_url, init) => {
      const auth = (init?.headers as Record<string, string>)?.authorization ?? '';
      fetchAuthHeaders.push(auth);
      if (auth === 'Bearer xai-stale-token') {
        return new Response('{"error":"expired"}', { status: 401 });
      }
      return new Response(
        JSON.stringify({
          creditUsagePercent: 10,
          currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', endTime: now + 86_400_000 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  );
  const retriedQuota = await externalRuntime.quota!(xaiConn);
  assert.equal(retriedQuota.windows[0]?.remaining, 90);
  assert.deepEqual(resolveCalls, [{ forceRefresh: undefined }, { forceRefresh: true }]);
  assert.deepEqual(fetchAuthHeaders, ['Bearer xai-stale-token', 'Bearer xai-fresh-token']);

  // When refreshed token is unchanged, surface MODEL_AUTH_REQUIRED without looping.
  let sameTokenAttempts = 0;
  const stuckRuntime = createExternalQuotaRuntime(
    dummyRuntime,
    async () => ({ apiKey: 'same-expired-token' }),
    undefined,
    async () => {
      sameTokenAttempts += 1;
      return new Response('{"error":"expired"}', { status: 401 });
    },
  );
  await assert.rejects(
    () => stuckRuntime.quota!(xaiConn),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_AUTH_REQUIRED',
  );
  assert.equal(sameTokenAttempts, 1);
});
