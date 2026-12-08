import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, PromptMessage } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { startAnthropicCompatBridge } from './bridges/anthropic-compat-bridge';
import { startCodexCompatBridge } from './bridges/codex-compat-bridge';
import { inspectAndRepairClaudeSessionJsonl } from './claude-profile';
import { dispatch } from './dispatch';
import { createLocalProviderImport } from './local-import';
import { createPi } from './pi';
import { piProxy } from './pi-proxy';
import { ChildProcesses } from './process';
import { TABLE } from './routes';
import { RunError, type Connection, type Kind, type Model, type Runtime, type Secrets } from './types';

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    version: 1,
    name: 'Test Connection',
    kind: 'pi',
    baseUrl: 'http://127.0.0.1:1',
    protocol: 'openai-chat',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

function memorySecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    async isAvailable() {
      return true;
    },
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    async remove(id) {
      map.delete(id);
    },
  };
}

// ============================================================================
// R7-01 / R7-03 / R7-04: Pi Proxy Multi-Turn Boundary Slice & Session Persistence
// ============================================================================

test('R7-01/R7-03/R7-04: piProxy slices strictly after last [tidehand-turn] across Responses, Gemini, Chat, and Anthropic while preserving steers', async () => {
  const seenBodies: Array<{ url: string; body: Data }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    seenBodies.push({ url: req.url ?? '', body: parsed });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if ((req.url ?? '').includes('/responses')) {
      res.end(
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: { id: 'resp_1', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5 } },
        })}\n\n`,
      );
      return;
    }
    if ((req.url ?? '').includes(':streamGenerateContent')) {
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        })}\n\n`,
      );
      return;
    }
    if ((req.url ?? '').includes('/messages')) {
      res.end(
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } })}\n\nevent: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      );
      return;
    }
    res.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. OpenAI Responses: Turn 1 reasoning & assistant items before the last [tidehand-turn] must NOT leak after U2
    const respProxy = await piProxy({
      connection: makeConnection({ baseUrl: `${base}/v1`, protocol: 'openai-responses' }),
      credentials: { apiKey: 'sk-test' },
      modelId: 'gpt-5.4',
      protocol: 'openai-responses',
      messages: [
        { role: 'user', content: 'Turn 1 prompt' },
        { role: 'assistant', content: 'Turn 1 answer' },
        { role: 'user', content: 'Turn 2 prompt' },
      ],
      tools: [],
      sessionMode: 'resume_owned',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    try {
      const r1 = await fetch(`${respProxy.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.4',
          stream: true,
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[tidehand-turn]' }] },
            { type: 'reasoning', id: 'rs_turn1_old', summary: [{ type: 'summary_text', text: 'old thought' }] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Turn 1 answer' }] },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[tidehand-turn]' }] },
          ],
        }),
      });
      assert.equal(r1.status, 200);
      await r1.text();
      const sentInput = seenBodies[0]!.body.input as Data[];
      assert.equal(
        sentInput.some((item) => item.id === 'rs_turn1_old'),
        false,
        'prior-turn reasoning must not bleed after Turn 2 prompt',
      );
      assert.equal(
        sentInput[sentInput.length - 1]?.role,
        'user',
        'latest Turn 2 user prompt must be last when no Turn 2 continuation exists',
      );

      // Steer after Turn 2 [tidehand-turn] must still match cleanly at post-slice index!
      respProxy.authorizeSteer('Pivot to tests');
      const r2 = await fetch(`${respProxy.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5.4',
          stream: true,
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[tidehand-turn]' }] },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Turn 1 answer' }] },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[tidehand-turn]' }] },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Pivot to tests' }] },
          ],
        }),
      });
      assert.equal(r2.status, 200);
      await r2.text();
      const steeredInput = seenBodies[1]!.body.input as Data[];
      assert.ok(
        JSON.stringify(steeredInput).includes('Pivot to tests'),
        'authorized mid-turn steer after [tidehand-turn] must be forwarded',
      );
    } finally {
      respProxy.close();
    }

    // 2. Gemini: Turn 1 ID-less functionCall/functionResponse before Turn 2 [tidehand-turn] must not skew Turn 2 seq
    seenBodies.length = 0;
    const gemProxy = await piProxy({
      connection: makeConnection({ baseUrl: `${base}/v1beta`, protocol: 'google-generative-ai' }),
      credentials: { apiKey: 'gm-key' },
      modelId: 'gemini-2.5-pro',
      protocol: 'google-generative-ai',
      messages: [{ role: 'user', content: 'Turn 2 Gemini' }],
      tools: [
        { name: 'read_file', description: 'Read file', inputSchema: { type: 'object' } },
        { name: 'old_tool', description: 'Old tool', inputSchema: { type: 'object' } },
      ],
      sessionMode: 'resume_owned',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({}),
    });
    try {
      const g1 = await fetch(`${gemProxy.baseUrl}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            { role: 'user', parts: [{ text: '[tidehand-turn]' }] },
            { role: 'model', parts: [{ functionCall: { name: 'old_tool', args: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'old_tool', response: { result: 'old' } } }] },
            { role: 'user', parts: [{ text: '[tidehand-turn]' }] },
          ],
          tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'old_tool' }] }],
        }),
      });
      assert.equal(g1.status, 200);
      await g1.text();

      const toolRes = await fetch(`${gemProxy.baseUrl}/tool`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'gem_turn2_call', name: 'read_file', input: {} }),
      });
      assert.equal(toolRes.status, 200);

      const g2 = await fetch(`${gemProxy.baseUrl}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            { role: 'user', parts: [{ text: '[tidehand-turn]' }] },
            { role: 'model', parts: [{ functionCall: { name: 'old_tool', args: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'old_tool', response: { result: 'old' } } }] },
            { role: 'user', parts: [{ text: '[tidehand-turn]' }] },
            { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
            { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { result: 'turn2-ok' } } }] },
          ],
          tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'old_tool' }] }],
        }),
      });
      assert.equal(g2.status, 200);
      await g2.text();
      const turn2PayloadStr = JSON.stringify(seenBodies[1]!.body.contents);
      assert.equal(turn2PayloadStr.includes('old_tool'), false, 'Turn 1 Gemini tool call must not leak into Turn 2');
      assert.equal(turn2PayloadStr.includes('turn2-ok'), true, 'Turn 2 ID-less Gemini functionResponse must be kept');
    } finally {
      gemProxy.close();
    }

    // 3. Anthropic: Turn 1 structured [tidehand-turn] and Turn 2 steer + tool result preserved cleanly
    seenBodies.length = 0;
    const antProxy = await piProxy({
      connection: makeConnection({ baseUrl: base, protocol: 'anthropic-messages' }),
      credentials: { apiKey: 'ant-key' },
      modelId: 'claude-sonnet-4-6',
      protocol: 'anthropic-messages',
      messages: [{ role: 'user', content: 'Turn 2 Anthropic' }],
      tools: [],
      sessionMode: 'resume_owned',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    try {
      const a1 = await fetch(`${antProxy.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          messages: [
            { role: 'user', content: [{ type: 'text', text: '[tidehand-turn]' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'stale turn 1 reply' }] },
            { role: 'user', content: [{ type: 'text', text: '[tidehand-turn]' }] },
          ],
        }),
      });
      assert.equal(a1.status, 200);
      await a1.text();
      assert.equal(JSON.stringify(seenBodies[0]!.body.messages).includes('stale turn 1 reply'), false);

      antProxy.authorizeSteer('Short answer only');
      const a2 = await fetch(`${antProxy.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          messages: [
            { role: 'user', content: [{ type: 'text', text: '[tidehand-turn]' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'stale turn 1 reply' }] },
            { role: 'user', content: [{ type: 'text', text: '[tidehand-turn]' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'working on turn 2' }] },
            { role: 'user', content: [{ type: 'text', text: 'Short answer only' }] },
          ],
        }),
      });
      assert.equal(a2.status, 200);
      await a2.text();
      const a2Str = JSON.stringify(seenBodies[1]!.body.messages);
      assert.equal(a2Str.includes('stale turn 1 reply'), false);
      assert.equal(a2Str.includes('working on turn 2'), true);
      assert.equal(a2Str.includes('Short answer only'), true);
    } finally {
      antProxy.close();
    }
  } finally {
    upstream.close();
  }
});

test('R7-04: pi.ts persists --session-dir only for directSdkMode or enableAutoCompaction, using --no-session for ordinary proxied runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-04-pi-persist-'));
  const capturePath = join(dir, 'argv.jsonl');
  const fakePi = join(dir, 'fake-pi');
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const modelsJson = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
const baseUrl = modelsJson.providers.tidehand.baseUrl;
const api = modelsJson.providers.tidehand.api;
const modelId = modelsJson.providers.tidehand.models[0].id;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ api, argv: process.argv.slice(2) }) + '\\n');
    if (api !== 'bedrock-converse-stream' && api !== 'google-vertex') {
      await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: req.message }], stream: false }),
      });
    }
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
  );
  chmodSync(fakePi, 0o755);

  const processes = new ChildProcesses();
  try {
    const pi = createPi(processes, join(dir, 'rt'), async () => fakePi);
    const connBase = makeConnection({ baseUrl: `http://127.0.0.1:${port}/v1`, protocol: 'openai-chat' });

    // 1. Proxied owned WITHOUT autoCompactTargetTokens -> --no-session
    await pi.run({
      connection: connBase,
      credentials: { apiKey: 'k' },
      modelId: 'gpt-5.4',
      sessionMode: 'new_owned',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    // 2. Proxied owned WITH autoCompactTargetTokens -> --session-dir
    await pi.run({
      connection: connBase,
      credentials: { apiKey: 'k' },
      modelId: 'gpt-5.4',
      sessionMode: 'new_owned',
      contextWindow: 128_000,
      autoCompactTargetTokens: 100_000,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    // 3. Direct SDK (Bedrock) owned WITHOUT autoCompactTargetTokens -> --session-dir
    await pi.run({
      connection: makeConnection({
        baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        protocol: 'bedrock-converse-stream',
      }),
      credentials: { apiKey: 'br-key' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      sessionMode: 'new_owned',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    const runs = readFileSync(capturePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { api: string; argv: string[] });
    assert.equal(runs[0]!.argv.includes('--no-session'), true);
    assert.equal(runs[0]!.argv.includes('--session-dir'), false);
    assert.equal(runs[1]!.argv.includes('--no-session'), false);
    assert.equal(runs[1]!.argv.includes('--session-dir'), true);
    assert.equal(runs[2]!.argv.includes('--no-session'), false);
    assert.equal(runs[2]!.argv.includes('--session-dir'), true);
  } finally {
    await processes.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R7-05: Bedrock / Vertex directSdkMode Pre-Execution Failover
// ============================================================================

test('R7-05: directSdkMode defers sent()/accepted() until first event, classifies pre-execution errors as unexecuted retryable, and fails over in dispatch()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-05-direct-failover-'));
  const fakePi = join(dir, 'fake-pi-direct');

  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const readline = require('node:readline');
const mode = process.env.TEST_DIRECT_MODE || 'rate_limit';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    // Real pi-agent-core always emits message_start/message_end for the initial user prompt before calling the model.
    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'user', content: req.message } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'user', content: req.message } }) + '\\n');
    if (mode === 'silent_empty') {
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    if (mode === 'mid_stream_error') {
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '503 Service Unavailable' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      return;
    }
    const errByMode = {
      rate_limit: '429 ThrottlingException: Too many requests',
      auth: '403 AccessDeniedException: ExpiredToken',
      not_found: '404 ResourceNotFoundException: Model not found',
      overflow: '400 ValidationException: Input is too long — context length exceeded',
    };
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: errByMode[mode] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
  );
  chmodSync(fakePi, 0o755);

  const processes = new ChildProcesses();
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  try {
    const pi = createPi(processes, join(dir, 'rt'), async () => fakePi);
    const bedrockConn = makeConnection({
      id: '11111111-1111-4111-8111-111111111111',
      baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
      protocol: 'bedrock-converse-stream',
    });

    // 1. Pre-execution rate limit, auth, and not-found -> unexecuted + retryable: true, sent() NEVER called
    for (const [mode, expectedCode] of [
      ['rate_limit', 'MODEL_RATE_LIMITED'],
      ['auth', 'MODEL_AUTH_FAILED'],
      ['not_found', 'MODEL_NOT_FOUND'],
    ] as const) {
      let sentCalls = 0;
      let acceptedCalls = 0;
      await assert.rejects(
        () =>
          pi.run({
            connection: bedrockConn,
            credentials: { apiKey: 'br-key', envVars: { TEST_DIRECT_MODE: mode } },
            modelId: 'anthropic.claude-sonnet-4-5',
            protocol: 'bedrock-converse-stream',
            sessionMode: 'new_ephemeral',
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
            signal: new AbortController().signal,
            sent: () => {
              sentCalls += 1;
            },
            accepted: () => {
              acceptedCalls += 1;
            },
            delta: () => {},
            callTool: async () => ({}),
            ask: async () => ({}),
          }),
        (err: unknown) =>
          err instanceof RunError &&
          err.code === expectedCode &&
          err.outcome === 'unexecuted' &&
          err.retryable === true,
      );
      assert.equal(sentCalls, 0, `${mode} pre-exec failure must not call sent()`);
      assert.equal(acceptedCalls, 0, `${mode} pre-exec failure must not call accepted()`);
    }

    // 1b. Silent empty agent_settled (only user message_end emitted, no assistant event) -> MODEL_PROMPT_NOT_STARTED (retryable)
    await assert.rejects(
      () =>
        pi.run({
          connection: bedrockConn,
          credentials: { apiKey: 'br-key', envVars: { TEST_DIRECT_MODE: 'silent_empty' } },
          modelId: 'anthropic.claude-sonnet-4-5',
          protocol: 'bedrock-converse-stream',
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_PROMPT_NOT_STARTED' &&
        err.outcome === 'unexecuted' &&
        err.retryable === true,
    );

    // 2. Context overflow before acceptance -> unexecuted + retryable: false
    await assert.rejects(
      () =>
        pi.run({
          connection: bedrockConn,
          credentials: { apiKey: 'br-key', envVars: { TEST_DIRECT_MODE: 'overflow' } },
          modelId: 'anthropic.claude-sonnet-4-5',
          protocol: 'bedrock-converse-stream',
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_CONTEXT_OVERFLOW' &&
        err.outcome === 'unexecuted' &&
        err.retryable === false,
    );

    // 3. Mid-stream error AFTER first text_delta -> sent() & accepted() called, outcome: 'failed', retryable: false
    let midSent = 0;
    let midAccepted = 0;
    await assert.rejects(
      () =>
        pi.run({
          connection: bedrockConn,
          credentials: { apiKey: 'br-key', envVars: { TEST_DIRECT_MODE: 'mid_stream_error' } },
          modelId: 'anthropic.claude-sonnet-4-5',
          protocol: 'bedrock-converse-stream',
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          signal: new AbortController().signal,
          sent: () => {
            midSent += 1;
          },
          accepted: () => {
            midAccepted += 1;
          },
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      (err: unknown) => err instanceof RunError && err.outcome === 'failed' && err.retryable === false,
    );
    assert.equal(midSent, 1);
    assert.equal(midAccepted, 1);

    // 4. End-to-end dispatch() failover from failing Bedrock primary to healthy backup route
    const backupConn = makeConnection({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Backup',
      kind: 'claude',
      baseUrl: undefined,
      protocol: 'anthropic-messages',
    });
    store.put(TABLE.connection, bedrockConn);
    store.put(TABLE.connection, backupConn);
    await secrets.set(
      bedrockConn.id,
      JSON.stringify({ apiKey: 'br-key', envVars: { TEST_DIRECT_MODE: 'rate_limit' } }),
    );
    await secrets.set(backupConn.id, JSON.stringify({ apiKey: 'backup-key' }));
    store.put(TABLE.model, {
      id: `${bedrockConn.id}:bedrock-m`,
      connectionId: bedrockConn.id,
      identityEpoch: 1,
      modelId: 'anthropic.claude-sonnet-4-5',
      modelKey: `${bedrockConn.id}:bedrock-m`,
      name: 'Bedrock',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      images: true,
      efforts: [],
    } satisfies Model);
    store.put(TABLE.model, {
      id: `${backupConn.id}:backup-m`,
      connectionId: backupConn.id,
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-5',
      modelKey: `${backupConn.id}:backup-m`,
      name: 'Backup',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      images: true,
      efforts: [],
    } satisfies Model);
    store.put(TABLE.route, {
      id: 'route-bedrock-failover',
      version: 1,
      name: 'Bedrock Failover',
      kind: 'modelRoute',
      strategy: 'priority',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: bedrockConn.id, modelId: 'anthropic.claude-sonnet-4-5', enabled: true },
        { connectionId: backupConn.id, modelId: 'claude-sonnet-4-5', enabled: true },
      ],
    });

    const noopRuntime: Runtime = {
      tools: true,
      async run() {
        return { text: '' };
      },
    };
    const backupRuntime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        input.accepted();
        input.delta('backup-succeeded');
        return { text: 'backup-succeeded' };
      },
    };
    const runtimes: Record<Kind, Runtime> = {
      pi,
      claude: backupRuntime,
      codex: noopRuntime,
      opencode: noopRuntime,
      antigravity: noopRuntime,
      'acp-plugin': noopRuntime,
    };
    const execution: Execution = {
      run: {
        id: 'run-r7-05',
        request: {
          requestId: 'req-r7-05',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: {},
          input: {},
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'modelRoute', routeId: 'route-bedrock-failover' },
        messages: [{ role: 'user', content: 'hello' }] satisfies PromptMessage[],
        tools: [],
        sessionMode: 'new_ephemeral',
      },
      signal: new AbortController().signal,
      attempt: () => 'att-r7-05',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };
    const result = await dispatch(store, secrets, runtimes, execution);
    assert.equal(result.text, 'backup-succeeded');
  } finally {
    await processes.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R7-08 & R7-26: Compat Bridges Mid-Stream Errors, Gemini /v1beta, DeepSeek Cache
// ============================================================================

test('R7-08/R7-26: compat bridges destroy downstream on abrupt SSE EOF, normalize Gemini /v1beta path, and map DeepSeek prompt_cache_hit_tokens', async () => {
  const seenUrls: string[] = [];
  let mode: 'truncate_chat' | 'truncate_anthropic' | 'truncate_gemini' | 'gemini_ok' | 'deepseek_cache' =
    'truncate_chat';

  const upstream = createServer(async (req, res) => {
    seenUrls.push(req.url ?? '');
    for await (const _chunk of req) {
      // drain
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (mode === 'truncate_chat') {
      // Partial chunk with NO finish_reason and NO [DONE], then abrupt EOF
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'halfway...' } }] })}\n\n`);
      res.end();
      return;
    }
    if (mode === 'truncate_anthropic') {
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cut off' } })}\n\n`,
      );
      res.end();
      return;
    }
    if (mode === 'truncate_gemini') {
      res.write(
        `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'cut' }] } }] })}\n\n`,
      );
      res.end();
      return;
    }
    if (mode === 'gemini_ok') {
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'gemini-v1beta-ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
        })}\n\n`,
      );
      return;
    }
    // deepseek_cache
    res.end(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'ds-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 500, completion_tokens: 20, prompt_cache_hit_tokens: 320 },
      })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Anthropic bridge <- truncated OpenAI Chat stream destroys downstream (streaming rejects; non-streaming 502)
    const antChatBridge = await startAnthropicCompatBridge({
      connection: makeConnection({ baseUrl: `${base}/v1`, protocol: 'openai-chat' }),
      credentials: { apiKey: 'k' },
      modelId: 'gpt-5.4',
      signal: new AbortController().signal,
    });
    try {
      mode = 'truncate_chat';
      const streamRes = await fetch(`${antChatBridge.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': antChatBridge.token },
        body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      });
      await assert.rejects(
        () => streamRes.text(),
        'truncated streaming response must abort instead of emitting message_stop',
      );

      const nonStreamRes = await fetch(`${antChatBridge.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': antChatBridge.token },
        body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      assert.equal(nonStreamRes.status, 502);
    } finally {
      await antChatBridge.close();
    }

    // 2. Anthropic bridge <- Gemini baseUrl WITHOUT /v1beta AND truncated Gemini stream
    const antGeminiNoV1Beta = await startAnthropicCompatBridge({
      connection: makeConnection({ baseUrl: base, protocol: 'google-generative-ai' }),
      credentials: { apiKey: 'gm-k' },
      modelId: 'gemini-2.5-pro',
      signal: new AbortController().signal,
    });
    try {
      seenUrls.length = 0;
      mode = 'gemini_ok';
      const okRes = await fetch(`${antGeminiNoV1Beta.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': antGeminiNoV1Beta.token },
        body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(seenUrls[0], '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');

      mode = 'truncate_gemini';
      const truncRes = await fetch(`${antGeminiNoV1Beta.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': antGeminiNoV1Beta.token },
        body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      });
      await assert.rejects(() => truncRes.text());
    } finally {
      await antGeminiNoV1Beta.close();
    }

    // 3. Codex bridge <- truncated Chat/Anthropic destroys downstream, and DeepSeek prompt_cache_hit_tokens maps cleanly
    const codexChatBridge = await startCodexCompatBridge({
      connection: makeConnection({ baseUrl: `${base}/v1`, protocol: 'openai-chat' }),
      credentials: { apiKey: 'ds-k' },
      modelId: 'deepseek-chat',
      signal: new AbortController().signal,
    });
    try {
      mode = 'truncate_chat';
      const truncChat = await fetch(`${codexChatBridge.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${codexChatBridge.token}` },
        body: JSON.stringify({ model: 'deepseek-chat', input: 'hi' }),
      });
      await assert.rejects(() => truncChat.text());

      mode = 'deepseek_cache';
      const dsRes = await fetch(`${codexChatBridge.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${codexChatBridge.token}` },
        body: JSON.stringify({ model: 'deepseek-chat', input: 'hi' }),
      });
      assert.equal(dsRes.status, 200);
      const sse = await dsRes.text();
      assert.ok(sse.includes('"cached_tokens":320'), 'DeepSeek prompt_cache_hit_tokens must populate cached_tokens');
    } finally {
      await codexChatBridge.close();
    }

    const codexAntBridge = await startCodexCompatBridge({
      connection: makeConnection({ baseUrl: base, protocol: 'anthropic-messages' }),
      credentials: { apiKey: 'ant-k' },
      modelId: 'claude-sonnet-4-6',
      signal: new AbortController().signal,
    });
    try {
      mode = 'truncate_anthropic';
      const truncAnt = await fetch(`${codexAntBridge.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${codexAntBridge.token}` },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', input: 'hi' }),
      });
      await assert.rejects(() => truncAnt.text());
    } finally {
      await codexAntBridge.close();
    }
  } finally {
    upstream.close();
  }
});

// ============================================================================
// R7-06: Claude JSONL Repair Preserves Same-Message Sibling Streaming Lines
// ============================================================================

test('R7-06: inspectAndRepairClaudeSessionJsonl does not clear pending tool_use on sibling assistant chunk with same message.id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-06-claude-repair-'));
  try {
    const configDir = join(dir, 'claude-cfg');
    const projectDir = join(configDir, 'projects', '-work');
    mkdirSync(projectDir, { recursive: true });

    // 1. Sibling streaming line sharing message.id='msg_1' must NOT clear pending tu_stream_1
    const sess1 = 'sess-sibling-msgid';
    const path1 = join(projectDir, `${sess1}.jsonl`);
    writeFileSync(
      path1,
      `${[
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Run command' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg_1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_stream_1', name: 'Bash', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'streaming tail...' }] },
        }),
      ].join('\n')}\n`,
    );
    const res1 = await inspectAndRepairClaudeSessionJsonl({ configDir, sessionId: sess1, cwd: '/work' });
    assert.equal(res1.status, 'repaired');
    if (res1.status === 'repaired') {
      assert.deepEqual(res1.danglingToolUseIds, ['tu_stream_1']);
      assert.equal(res1.removedLines, 2);
    }

    // 2. Distinct subsequent assistant message.id='msg_2' without tool_use DOES settle earlier cancelled tool_use
    const sess2 = 'sess-distinct-msgid';
    const path2 = join(projectDir, `${sess2}.jsonl`);
    writeFileSync(
      path2,
      `${[
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Run command' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            id: 'msg_1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_old', name: 'Bash', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { id: 'msg_2', role: 'assistant', content: [{ type: 'text', text: 'Recovered answer' }] },
        }),
      ].join('\n')}\n`,
    );
    const res2 = await inspectAndRepairClaudeSessionJsonl({ configDir, sessionId: sess2, cwd: '/work' });
    assert.equal(res2.status, 'clean');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R7-26: local-import accepts internal ASCII spaces via validModelId()
// ============================================================================

test('R7-26: local-import parses model IDs containing internal ASCII spaces via validModelId()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-26-local-import-'));
  const store = openWorkspace(dir);
  try {
    const claudeDir = join(dir, 'claude-cfg');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'Claude 3.7 Sonnet',
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-gateway-test-token',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'GPT 5.4 Fast',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'bad\ttab-model',
        },
      }),
    );

    const importer = createLocalProviderImport(
      store,
      async () => ({}),
      () => ({
        home: dir,
        env: { CLAUDE_CONFIG_DIR: claudeDir },
      }),
    );
    const preview = await importer.preview();
    const claudeRow = preview.rows.find((row) => row.source === 'claude-code');
    assert.ok(claudeRow);
    assert.deepEqual(
      claudeRow.models.map((m) => m.modelId),
      ['Claude 3.7 Sonnet', 'GPT 5.4 Fast'],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
