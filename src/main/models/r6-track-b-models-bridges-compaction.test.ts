import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { HostError, type Data, type Execution, type Models, type Run, type Runs } from '../../shared/host';
import type { CapabilitySnapshot } from '../capabilities/registry';
import { executeDagFlow } from '../domains/flow-dag-runner';
import {
  advanceGroupBotCursor,
  buildGroupResumedTurnContextSections,
  createGroupTurnContextManager,
  type GroupBotCursor,
} from '../domains/group-chat-history';
import { createSideQuestion } from '../domains/side-question';
import { openWorkspace } from '../storage/sqlite';
import { classifyAntigravityError, createAntigravity } from './antigravity';
import { startAnthropicCompatBridge } from './bridges/anthropic-compat-bridge';
import { startCodexCompatBridge } from './bridges/codex-compat-bridge';
import {
  compactWithExecutionHarnessBridge,
  executionHarnessField,
  isExecutionHarnessSupportedForProtocol,
  runWithExecutionHarnessBridge,
} from './bridges/harness-router';
import { createClaude } from './claude';
import { inspectAndRepairClaudeSessionJsonl } from './claude-profile';
import { codexQuota } from './codex';
import { bindHostModelAvailability, createModels } from './index';
import { endpoint } from './network';
import { createPi } from './pi';
import { piProxy } from './pi-proxy';
import { ChildProcesses } from './process';
import { createProviderImport } from './provider-import';
import {
  parseClaudeOAuthUsage,
  parseDeepSeekBalance,
  parseKimiCodeUsage,
  parseOpenRouterCredits,
} from './quota-providers';
import { resolve as resolveRoute, TABLE } from './routes';
import { pickRoute, quotaMetrics } from './strategy';
import { RunError, validModelId, type Connection, type Kind, type Model, type Runtime, type Secrets } from './types';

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

// ============================================================================
// R6-08: Codex spendControlReached / credits_depleted Hard-Block Protection
// ============================================================================

test('R6-08: Codex spendControlReached and credits_depleted hard blocks persist after window resets', () => {
  const now = 2_000_000_000_000;
  const pastSec = Math.floor((now - 120_000) / 1000);
  const future = now + 3_600_000;
  const past = now - 60_000;

  const spendBlocked = codexQuota(
    {
      spendControlReached: true,
      primary: { usedPercent: 100, resetsAt: pastSec, windowDurationMins: 300 },
      secondary: { usedPercent: 40, resetsAt: pastSec, windowDurationMins: 10_080 },
      credits: { hasCredits: false, unlimited: false },
    },
    now,
  );
  assert.equal(spendBlocked.blocked, true);
  assert.equal(spendBlocked.accountBlocked, true);
  // Even though both rate-limit windows have already reset, account hard block MUST remain active.
  assert.equal(quotaMetrics(spendBlocked, now, 'gpt-5.4').blocked, true);

  const creditsDepleted = codexQuota(
    {
      rateLimitReachedType: 'workspace_owner_credits_depleted',
      primary: { usedPercent: 100, resetsAt: pastSec, windowDurationMins: 300 },
      credits: { hasCredits: false, unlimited: false },
    },
    now,
  );
  assert.equal(creditsDepleted.accountBlocked, true);
  assert.equal(quotaMetrics(creditsDepleted, now, 'gpt-5.4').blocked, true);

  // Timeless balance exhaustion (OpenRouter / DeepSeek) sets accountBlocked and stays blocked.
  const openRouterZero = parseOpenRouterCredits({ data: { total_credits: 10, total_usage: 10 } }, now);
  assert.ok(openRouterZero);
  assert.equal(openRouterZero.accountBlocked, true);
  assert.equal(quotaMetrics(openRouterZero, now, 'openai/gpt-5.4').blocked, true);

  const deepSeekZero = parseDeepSeekBalance(
    { is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0' }] },
    now,
  );
  assert.ok(deepSeekZero);
  assert.deepEqual(deepSeekZero.windows, []);
  assert.deepEqual(deepSeekZero.balances, [{ currency: 'USD', amount: 0 }]);
  assert.equal(deepSeekZero.accountBlocked, true);
  assert.equal(quotaMetrics(deepSeekZero, now, 'deepseek-chat').blocked, true);

  // Funded pay-as-you-go DeepSeek balance must NOT pretend to be an included 0-cost subscription or 100% headroom.
  const deepSeekFunded = parseDeepSeekBalance(
    { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '42.50' }] },
    now,
  );
  assert.ok(deepSeekFunded);
  const dsMetrics = quotaMetrics(deepSeekFunded, now, 'deepseek-chat', 10);
  assert.equal(dsMetrics.blocked, false);
  assert.equal(dsMetrics.belowReserve, false);
  assert.equal(dsMetrics.included, false);
  assert.equal(dsMetrics.headroom, undefined);

  const subQuota = {
    observedAt: now,
    credits: false,
    blocked: false,
    windows: [{ remaining: 80, minutes: 300, resetsAt: future }],
  };
  const cheapestPick = pickRoute(
    [
      { key: 'ds-api', weight: 1, running: 0, quota: deepSeekFunded, modelId: 'deepseek-chat', cost: 2 },
      { key: 'sub', weight: 1, running: 0, quota: subQuota, modelId: 'gpt-5.4', cost: 10 },
    ],
    'cheapest',
    {},
    now,
  );
  assert.equal(cheapestPick.picked, 'sub', 'cheapest must prefer included subscription over pay-as-you-go balance API');

  const headroomPick = pickRoute(
    [
      { key: 'ds-api', weight: 1, running: 0, quota: deepSeekFunded, modelId: 'deepseek-chat' },
      { key: 'sub', weight: 1, running: 0, quota: subQuota, modelId: 'gpt-5.4' },
    ],
    'headroom',
    {},
    now,
  );
  assert.equal(headroomPick.picked, 'sub', 'headroom must prefer real subscription percentage over balance-only API');

  // Legacy unscoped snapshot with blocked=true and non-exhausted active windows stays blocked.
  const legacyHealthyWindowHardBlock = {
    observedAt: now - 300_000,
    credits: false,
    blocked: true,
    windows: [{ remaining: 50, resetsAt: future, minutes: 300 }],
  };
  assert.equal(quotaMetrics(legacyHealthyWindowHardBlock, now, 'gpt-5.4').blocked, true);

  // Claude OAuth & Kimi normal window exhaustion recovers automatically once the reset window expires.
  const claudeQuota = parseClaudeOAuthUsage(
    {
      five_hour: { utilization: 100, resets_at: new Date(past).toISOString() },
      seven_day: { utilization: 35, resets_at: new Date(future).toISOString() },
    },
    now - 300_000,
  );
  assert.ok(claudeQuota);
  assert.equal(claudeQuota.accountBlocked, undefined);
  assert.equal(claudeQuota.blocked, true);
  // Before reset: blocked
  assert.equal(quotaMetrics(claudeQuota, past - 1_000, 'claude-sonnet-4-5').blocked, true);
  // After 5h window reset (7d window still has 65% remaining): automatically recovered!
  assert.equal(quotaMetrics(claudeQuota, now, 'claude-sonnet-4-5').blocked, false);
  assert.equal(quotaMetrics(claudeQuota, now).blocked, false);

  const kimiQuota = parseKimiCodeUsage(
    {
      usage: { limit: 100, remaining: 40, resetTime: future },
      limits: [{ detail: { limit: 100, remaining: 0, resetTime: past }, window: { duration: 5, timeUnit: 'HOUR' } }],
    },
    now - 300_000,
  );
  assert.ok(kimiQuota);
  assert.equal(kimiQuota.accountBlocked, undefined);
  assert.equal(quotaMetrics(kimiQuota, past - 1_000, 'kimi-k2').blocked, true);
  assert.equal(quotaMetrics(kimiQuota, now, 'kimi-k2').blocked, false);
  assert.equal(quotaMetrics(kimiQuota, now).blocked, false);

  // Explicit accountBlocked also dominates even when scoped windows are healthy.
  const scopedWithAccountBlock = {
    observedAt: now,
    credits: false,
    blocked: true,
    accountBlocked: true,
    windows: [
      { label: 'Gemini 5h', pool: 'gemini' as const, models: ['gemini-2.5-pro'], remaining: 80, resetsAt: future },
    ],
  };
  assert.equal(quotaMetrics(scopedWithAccountBlock, now, 'gemini-2.5-pro').blocked, true);

  // Scoped multi-pool quota without accountBlocked still clears stale connection-level blocked on reset.
  const scopedPostReset = {
    observedAt: now - 300_000,
    credits: false,
    blocked: true,
    windows: [
      { label: 'Gemini 5h', pool: 'gemini' as const, models: ['gemini-2.5-pro'], remaining: 0, resetsAt: past },
      {
        label: 'Claude 5h',
        pool: 'claude_gpt' as const,
        models: ['claude-sonnet-4-5'],
        remaining: 90,
        resetsAt: future,
      },
    ],
  };
  assert.equal(quotaMetrics(scopedPostReset, now, 'gemini-2.5-pro').blocked, false);
  assert.equal(quotaMetrics(scopedPostReset, now, 'claude-sonnet-4-5').blocked, false);
});

// ============================================================================
// R6-09: Pi Session Persistence Decoupled from enableAutoCompaction
// ============================================================================

test('R6-09: Pi persists --session-dir/--session-id for owned non-probe sessions including Bedrock/Vertex and supports compactSession()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-09-pi-'));
  const capturePath = join(dir, 'captured.jsonl');
  const fakePi = join(dir, 'fake-pi');

  writeFileSync(
    fakePi,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const sessionDirIdx = argv.indexOf('--session-dir');
const sessionIdIdx = argv.indexOf('--session-id');
const sessionDir = sessionDirIdx >= 0 ? argv[sessionDirIdx + 1] : null;
const sessionId = sessionIdIdx >= 0 ? argv[sessionIdIdx + 1] : null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction' || req.type === 'set_thinking_level') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ mode: 'prompt', argv, sessionDir, sessionId, message: req.message }) + '\\n');
    if (sessionDir && sessionId) {
      fs.appendFileSync(path.join(sessionDir, sessionId + '.jsonl'), JSON.stringify({ role: 'user', content: req.message }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  } else if (req.type === 'compact') {
    fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ mode: 'compact', argv, sessionDir, sessionId }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'compact', success: true, data: { summary: 'Compacted Bedrock history', estimatedTokensAfter: 420 } }) + '\\n');
  } else if (req.type === 'get_session_stats') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'get_session_stats', success: true, data: { contextUsage: { tokens: 410 } } }) + '\\n');
  }
});
`,
  );
  chmodSync(fakePi, 0o755);

  try {
    const pi = createPi(new ChildProcesses(), dir, async () => fakePi);
    const connId = '11111111-1111-4111-8111-111111111111';
    const bedrockConn = makeConnection({
      id: connId,
      baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
      protocol: 'bedrock-converse-stream',
    });

    // 1. Owned Bedrock session WITHOUT autoCompactTargetTokens still passes --session-dir and writes .jsonl
    const out = await pi.run({
      connection: bedrockConn,
      credentials: { apiKey: 'bedrock-token' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      sessionMode: 'new_owned',
      messages: [
        { role: 'system', content: 'System instructions' },
        { role: 'user', content: 'Hello Bedrock Turn 1' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(out.text, 'done');
    assert.ok(out.handle);

    const historyFile = join(dir, connId, '1', out.handle!, 'history', `${out.handle!}.jsonl`);
    assert.equal(existsSync(historyFile), true, 'Bedrock owned session must persist .jsonl history');

    // 1b. Turn 2 resume_owned with existing .jsonl sends ONLY the latest turn (no duplicated prior history)
    const out2 = await pi.run({
      connection: bedrockConn,
      credentials: { apiKey: 'bedrock-token' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      sessionMode: 'resume_owned',
      handle: out.handle!,
      messages: [
        { role: 'system', content: 'System instructions' },
        { role: 'user', content: 'Hello Bedrock Turn 1' },
        { role: 'assistant', content: 'Reply to Turn 1' },
        { role: 'user', content: 'Follow-up Turn 2' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(out2.text, 'done');
    assert.equal(out2.handle, out.handle);

    // 1c. resume_owned when .jsonl is missing falls back to sending full message history
    const missingHandle = '99999999-9999-4999-8999-999999999999';
    await pi.run({
      connection: bedrockConn,
      credentials: { apiKey: 'bedrock-token' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      sessionMode: 'resume_owned',
      handle: missingHandle,
      messages: [
        { role: 'system', content: 'System instructions' },
        { role: 'user', content: 'Prior turn missing jsonl' },
        { role: 'assistant', content: 'Prior reply' },
        { role: 'user', content: 'Latest turn' },
      ],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    // 2. compactSession() finds the persisted .jsonl and succeeds
    const compactRes = await pi.compactSession!({
      connection: bedrockConn,
      credentials: { apiKey: 'bedrock-token' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      handle: out.handle!,
      signal: new AbortController().signal,
    });
    assert.equal(compactRes.status, 'compacted');
    assert.equal(compactRes.summary, 'Compacted Bedrock history');
    assert.equal(compactRes.usage?.contextTokens, 410);

    // 3. Ephemeral and probe runs still pass --no-session
    await pi.run({
      connection: bedrockConn,
      credentials: { apiKey: 'bedrock-token' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'Ephemeral' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    await pi.run({
      connection: bedrockConn,
      credentials: { apiKey: 'bedrock-token' },
      modelId: 'anthropic.claude-sonnet-4-5',
      protocol: 'bedrock-converse-stream',
      sessionMode: 'new_owned',
      probe: true,
      messages: [{ role: 'user', content: 'Probe' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    const lines = readFileSync(capturePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { mode: string; argv: string[]; sessionDir: string | null; message?: string });
    assert.equal(lines[0]!.argv.includes('--no-session'), false);
    assert.equal(lines[0]!.argv.includes('--session-dir'), true);
    assert.ok(lines[0]!.message?.includes('System instructions'));
    assert.ok(lines[0]!.message?.includes('Hello Bedrock Turn 1'));

    // Turn 2 resume_owned with existing .jsonl must NOT re-send prior turns or system prompt
    assert.equal(lines[1]!.mode, 'prompt');
    assert.equal(lines[1]!.message, 'Follow-up Turn 2');
    assert.equal(lines[1]!.message?.includes('Hello Bedrock Turn 1'), false);
    assert.equal(lines[1]!.message?.includes('Reply to Turn 1'), false);
    assert.equal(lines[1]!.message?.includes('System instructions'), false);

    // resume_owned without existing .jsonl falls back to full messages
    assert.equal(lines[2]!.mode, 'prompt');
    assert.ok(lines[2]!.message?.includes('Prior turn missing jsonl'));
    assert.ok(lines[2]!.message?.includes('Latest turn'));

    assert.equal(lines[3]!.mode, 'compact');
    assert.equal(lines[4]!.argv.includes('--no-session'), true);
    assert.equal(lines[5]!.argv.includes('--no-session'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R6-10 & R6-22: Compat Bridge Headers, Cross-Turn Gemini Thought Signatures,
// Cache Read Metrics, SIWC Normalization, and Harness Validation
// ============================================================================

test('R6-10: anthropic-compat-bridge merges anthropic-beta, emits cache_read_input_tokens, and persists Gemini thoughtSignature across turns', async () => {
  // 1. anthropic-messages passthrough merges incoming anthropic-beta with credentials headers
  let capturedBeta: string | undefined;
  const anthropicUpstream = createServer(async (req, res) => {
    capturedBeta = typeof req.headers['anthropic-beta'] === 'string' ? req.headers['anthropic-beta'] : undefined;
    for await (const _chunk of req) {
      // drain
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }),
    );
  });
  await new Promise<void>((resolve) => anthropicUpstream.listen(0, '127.0.0.1', resolve));
  const anthropicPort = (anthropicUpstream.address() as { port: number }).port;

  const anthropicBridge = await startAnthropicCompatBridge({
    connection: makeConnection({
      baseUrl: `http://127.0.0.1:${anthropicPort}`,
      protocol: 'anthropic-messages',
    }),
    credentials: { apiKey: 'sk-ant', headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' } },
    modelId: 'claude-sonnet-4-5',
    signal: new AbortController().signal,
  });
  try {
    const resp = await fetch(`${anthropicBridge.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': anthropicBridge.token,
        'anthropic-beta': 'interleaved-thinking-2025-05-14,prompt-caching-2024-07-31',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    assert.equal(resp.status, 200);
    assert.equal(capturedBeta, 'prompt-caching-2024-07-31,interleaved-thinking-2025-05-14');
  } finally {
    await anthropicBridge.close();
    anthropicUpstream.close();
  }

  // 2. OpenAI Chat cached_tokens -> Anthropic cache_read_input_tokens without double-counting input_tokens
  const chatUpstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'cached reply' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 750 },
        },
      })}\n\n`,
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => chatUpstream.listen(0, '127.0.0.1', resolve));
  const chatPort = (chatUpstream.address() as { port: number }).port;

  const chatBridge = await startAnthropicCompatBridge({
    connection: makeConnection({
      baseUrl: `http://127.0.0.1:${chatPort}/v1`,
      protocol: 'openai-chat',
    }),
    credentials: { apiKey: 'sk-openai' },
    modelId: 'gpt-5.4',
    signal: new AbortController().signal,
  });
  try {
    const resp = await fetch(`${chatBridge.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': chatBridge.token },
      body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as { usage: Data };
    assert.equal(body.usage.input_tokens, 250);
    assert.equal(body.usage.cache_read_input_tokens, 750);
    assert.equal(body.usage.output_tokens, 40);
  } finally {
    await chatBridge.close();
    chatUpstream.close();
  }

  // 3. Cross-turn Gemini thoughtSignature LRU persistence via runWithExecutionHarnessBridge + cachedContentTokenCount
  const geminiBodies: Data[] = [];
  const geminiUpstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    geminiBodies.push(parsed);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (geminiBodies.length === 1) {
      res.end(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: { id: 'call_gem_1', name: 'lookup', args: { q: 'status' } },
                    thoughtSignature: 'sig-turn1-xyz',
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20, cachedContentTokenCount: 300 },
        })}\n\n`,
      );
    } else {
      res.end(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'All good' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 600, candidatesTokenCount: 15, cachedContentTokenCount: 400 },
        })}\n\n`,
      );
    }
  });
  await new Promise<void>((resolve) => geminiUpstream.listen(0, '127.0.0.1', resolve));
  const geminiPort = (geminiUpstream.address() as { port: number }).port;

  let turnIdx = 0;
  let turn1Usage: Data | undefined;
  const fakeClaude: Runtime = {
    tools: true,
    async run(input) {
      turnIdx += 1;
      const bridgeUrl = input.loopbackBridge!.baseUrl;
      const bridgeToken = input.loopbackBridge!.token;
      if (turnIdx === 1) {
        const res = await fetch(`${bridgeUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': bridgeToken },
          body: JSON.stringify({
            model: input.modelId,
            messages: [{ role: 'user', content: 'Check status' }],
            stream: false,
          }),
        });
        const payload = (await res.json()) as { usage: Data };
        turn1Usage = payload.usage;
        return { text: 'step1', handle: 'claude-sess-gemini-1' };
      }
      // Turn 2 replays tool_use WITHOUT thoughtSignature on the Anthropic block; bridge must re-inject cached sig.
      await fetch(`${bridgeUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': bridgeToken },
        body: JSON.stringify({
          model: input.modelId,
          messages: [
            { role: 'user', content: 'Check status' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'call_gem_1', name: 'lookup', input: { q: 'status' } }],
            },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_gem_1', content: 'healthy' }] },
          ],
          stream: false,
        }),
      });
      return { text: 'All good', handle: 'claude-sess-gemini-1' };
    },
  };
  const noopRuntime: Runtime = {
    tools: true,
    async run() {
      return { text: '' };
    },
  };
  const runtimes: Record<Kind, Runtime> = {
    pi: noopRuntime,
    claude: fakeClaude,
    codex: noopRuntime,
    opencode: noopRuntime,
    antigravity: noopRuntime,
    'acp-plugin': noopRuntime,
  };
  const geminiConn = makeConnection({
    id: '22222222-2222-4222-8222-222222222222',
    kind: 'pi',
    executionHarness: 'claude',
    baseUrl: `http://127.0.0.1:${geminiPort}/v1beta`,
    protocol: 'google-generative-ai',
  });
  try {
    const r1 = await runWithExecutionHarnessBridge(runtimes, {
      connection: geminiConn,
      credentials: { apiKey: 'gem-key' },
      modelId: 'gemini-2.5-pro',
      protocol: 'google-generative-ai',
      sessionMode: 'new_owned',
      messages: [{ role: 'user', content: 'Check status' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(r1.handle, 'claude-sess-gemini-1');
    assert.equal(turn1Usage?.input_tokens, 200);
    assert.equal(turn1Usage?.cache_read_input_tokens, 300);

    await runWithExecutionHarnessBridge(runtimes, {
      connection: geminiConn,
      credentials: { apiKey: 'gem-key' },
      modelId: 'gemini-2.5-pro',
      protocol: 'google-generative-ai',
      sessionMode: 'resume_owned',
      handle: r1.handle,
      messages: [{ role: 'user', content: 'Continue' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    const turn2Contents = geminiBodies[1]!.contents as Array<{ role: string; parts: Array<Data> }>;
    const replayedCallPart = turn2Contents.flatMap((c) => c.parts).find((p) => p.functionCall);
    assert.equal(replayedCallPart?.thoughtSignature, 'sig-turn1-xyz');
  } finally {
    geminiUpstream.close();
  }
});

test('R6-10: ChatGPT SIWC normalization in compat bridges and unsupported (protocol, executionHarness) rejection', async () => {
  // 1. Validate executionHarnessField protocol compatibility matrix
  assert.equal(isExecutionHarnessSupportedForProtocol('codex', 'google-generative-ai'), false);
  assert.equal(isExecutionHarnessSupportedForProtocol('claude', 'bedrock-converse-stream'), false);
  assert.equal(isExecutionHarnessSupportedForProtocol('codex', 'google-vertex'), false);
  assert.equal(isExecutionHarnessSupportedForProtocol('claude', 'google-generative-ai'), true);

  assert.throws(
    () => executionHarnessField('pi', 'codex', undefined, 'google-generative-ai'),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_UNAVAILABLE',
  );
  assert.throws(
    () => executionHarnessField('pi', 'claude', undefined, 'bedrock-converse-stream'),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_UNAVAILABLE',
  );
  assert.throws(
    () => executionHarnessField('pi', 'codex', undefined, 'google-vertex'),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_UNAVAILABLE',
  );
  // Changing protocol to google-vertex without requesting harness gracefully resets previous claude harness to pi ({})
  assert.deepEqual(executionHarnessField('pi', undefined, 'claude', 'google-vertex'), {});

  // 1b. Runtime entry guard rejects legacy DB rows with invalid (protocol, executionHarness) combos cleanly
  const stubRuntime: Runtime = {
    tools: true,
    async run() {
      return { text: 'unexpected' };
    },
    async compactSession() {
      return { status: 'compacted', summary: 'unexpected' };
    },
  };
  const stubRuntimes: Record<Kind, Runtime> = {
    pi: stubRuntime,
    claude: stubRuntime,
    codex: stubRuntime,
    opencode: stubRuntime,
    antigravity: stubRuntime,
    'acp-plugin': stubRuntime,
  };
  await assert.rejects(
    () =>
      runWithExecutionHarnessBridge(stubRuntimes, {
        connection: makeConnection({
          kind: 'pi',
          executionHarness: 'claude',
          protocol: 'bedrock-converse-stream',
          baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        }),
        credentials: { apiKey: 'k' },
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
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_UNAVAILABLE',
  );
  await assert.rejects(
    () =>
      runWithExecutionHarnessBridge(stubRuntimes, {
        connection: makeConnection({
          kind: 'pi',
          executionHarness: 'codex',
          protocol: 'google-generative-ai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        }),
        credentials: { apiKey: 'k' },
        modelId: 'gemini-2.5-pro',
        protocol: 'google-generative-ai',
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
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_UNAVAILABLE',
  );
  await assert.rejects(
    () =>
      compactWithExecutionHarnessBridge(stubRuntimes, {
        connection: makeConnection({
          kind: 'pi',
          executionHarness: 'codex',
          protocol: 'google-generative-ai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        }),
        credentials: { apiKey: 'k' },
        modelId: 'gemini-2.5-pro',
        protocol: 'google-generative-ai',
        handle: 'legacy-handle',
        signal: new AbortController().signal,
      }),
    (err: unknown) => err instanceof HostError && err.code === 'MODEL_PROTOCOL_UNAVAILABLE',
  );

  // 1c. Gemini thoughtSignature LRU map at capacity (256) does not evict oldest unrelated entry when updating existing callId
  const lruSignatures = new Map<string, string>();
  for (let i = 0; i < 256; i += 1) {
    lruSignatures.set(`call_${i}`, `sig_${i}`);
  }
  const lruUpstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: { id: 'call_5', name: 'lookup', args: {} },
                  thoughtSignature: 'sig_5_updated',
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      })}\n\n`,
    );
  });
  await new Promise<void>((resolve) => lruUpstream.listen(0, '127.0.0.1', resolve));
  const lruPort = (lruUpstream.address() as { port: number }).port;
  const lruBridge = await startAnthropicCompatBridge({
    connection: makeConnection({ baseUrl: `http://127.0.0.1:${lruPort}/v1beta`, protocol: 'google-generative-ai' }),
    credentials: { apiKey: 'gem-key' },
    modelId: 'gemini-2.5-pro',
    geminiThoughtSignatures: lruSignatures,
    signal: new AbortController().signal,
  });
  try {
    const resp = await fetch(`${lruBridge.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': lruBridge.token },
      body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    assert.equal(resp.status, 200);
    await resp.json();
    assert.equal(lruSignatures.size, 256);
    assert.equal(
      lruSignatures.get('call_0'),
      'sig_0',
      'oldest unrelated key must not be evicted on existing key update',
    );
    assert.equal(lruSignatures.get('call_5'), 'sig_5_updated');
  } finally {
    await lruBridge.close();
    lruUpstream.close();
  }

  // 2. ChatGPT SIWC request normalization & SSE tool namespace unwrapping through codex-compat-bridge
  let capturedSiwcBody: Data | undefined;
  const siwcUpstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    capturedSiwcBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      `event: response.output_item.added\ndata: ${JSON.stringify({
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          call_id: 'c1',
          namespace: 'tidehand',
          name: 'tidehand.read_file',
          arguments: '{}',
        },
      })}\n\n`,
    );
  });
  await new Promise<void>((resolve) => siwcUpstream.listen(0, '127.0.0.1', resolve));
  const siwcPort = (siwcUpstream.address() as { port: number }).port;

  const siwcBridge = await startCodexCompatBridge({
    connection: makeConnection({
      presetId: CHATGPT_SIWC_PRESET_ID,
      baseUrl: `http://127.0.0.1:${siwcPort}/v1`,
      protocol: 'openai-responses',
      authMode: 'oauth',
    }),
    credentials: { apiKey: 'siwc-token' },
    modelId: 'gpt-5.4',
    signal: new AbortController().signal,
  });
  try {
    const resp = await fetch(`${siwcBridge.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${siwcBridge.token}`,
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        instructions: 'System prompt',
        max_output_tokens: 4096,
        temperature: 0.7,
        input: [{ role: 'user', content: 'Read file' }],
        tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
      }),
    });
    assert.equal(resp.status, 200);
    const sseText = await resp.text();
    // SIWC adapter must strip max_output_tokens/temperature, inline instructions as developer, and wrap tools into tidehand namespace
    assert.equal(capturedSiwcBody?.max_output_tokens, undefined);
    assert.equal(capturedSiwcBody?.temperature, undefined);
    assert.equal(capturedSiwcBody?.store, false);
    const siwcTools = capturedSiwcBody?.tools as Array<Data> | undefined;
    assert.equal(siwcTools?.[0]?.type, 'namespace');
    assert.equal(siwcTools?.[0]?.name, 'tidehand');
    // Unwrapped SSE output must expose canonical un-namespaced tool name
    assert.ok(sseText.includes('"name":"read_file"'));
    assert.equal(sseText.includes('"tidehand.read_file"'), false);
  } finally {
    await siwcBridge.close();
    siwcUpstream.close();
  }
});

// ============================================================================
// R6-11: Space-Safe Gateway Model IDs
// ============================================================================

test('R6-11: validModelId allows internal ASCII spaces while rejecting leading/trailing whitespace and control chars, and storeCatalog persists space IDs', async () => {
  assert.equal(validModelId('GPT 5.4 Fast'), 'GPT 5.4 Fast');
  assert.equal(validModelId('Claude 3.7 Sonnet'), 'Claude 3.7 Sonnet');
  assert.throws(
    () => validModelId(' leading-space'),
    (e: unknown) => e instanceof HostError && e.code === 'INVALID_MODEL_ID',
  );
  assert.throws(
    () => validModelId('trailing-space '),
    (e: unknown) => e instanceof HostError && e.code === 'INVALID_MODEL_ID',
  );
  assert.throws(
    () => validModelId('bad\ttab'),
    (e: unknown) => e instanceof HostError && e.code === 'INVALID_MODEL_ID',
  );
  assert.throws(
    () => validModelId('bad\nline'),
    (e: unknown) => e instanceof HostError && e.code === 'INVALID_MODEL_ID',
  );
  assert.throws(
    () => validModelId('bad\u00a0nbsp'),
    (e: unknown) => e instanceof HostError && e.code === 'INVALID_MODEL_ID',
  );
  assert.throws(
    () => validModelId(''),
    (e: unknown) => e instanceof HostError && e.code === 'INVALID_MODEL_INPUT',
  );

  // End-to-end catalog refresh persists space-containing model IDs cleanly
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-11-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  const fakePi: Runtime = {
    tools: true,
    async catalog() {
      return [
        { modelId: 'Claude 3.7 Sonnet', name: 'Claude 3.7 Sonnet', tools: true },
        { modelId: 'GPT 5.4 Fast', name: 'GPT 5.4 Fast', tools: true },
      ];
    },
    async run() {
      return { text: 'ok' };
    },
  };
  try {
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'rt'),
      dataRoot: dir,
      runtimes: { pi: fakePi },
      startRuntimeUpdateScheduler: false,
    });
    const saved = (await models.handlers['models.saveConnection']!({
      name: 'Gateway',
      kind: 'pi',
      baseUrl: 'https://gateway.example.com/v1',
      protocol: 'openai-chat',
      apiKey: 'gw-key',
    })) as Data;
    const listed = (await models.handlers['models.refreshCatalog']!({ connectionId: saved.id })) as Array<Data>;
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((m) => m.id).sort(), ['Claude 3.7 Sonnet', 'GPT 5.4 Fast']);

    // provider-import.ts accepts internal ASCII spaces via validModelId() and rejects leading/trailing spaces
    const importOkPath = join(dir, 'import-ok.json');
    writeFileSync(
      importOkPath,
      JSON.stringify({
        providers: [
          {
            name: 'Space Gateway',
            kind: 'pi',
            baseUrl: 'https://gateway.example.com/v1',
            protocol: 'openai-chat',
            apiKey: 'gw-key',
            models: ['GPT 5.4 Fast', { modelId: 'Claude 3.7 Sonnet', name: 'Claude 3.7 Sonnet' }],
          },
          {
            name: 'Bad Space Gateway',
            kind: 'pi',
            baseUrl: 'https://gateway.example.com/v1',
            protocol: 'openai-chat',
            apiKey: 'gw-key',
            models: [' leading-invalid'],
          },
        ],
      }),
    );
    const savedConfigs: Data[] = [];
    const importer = createProviderImport(
      async () => importOkPath,
      async (cfg) => {
        savedConfigs.push(cfg);
        return {};
      },
    );
    const preview = (await importer.preview()) as {
      id: string;
      rows: Array<{ id: number; modelCount: number; error?: string }>;
    };
    assert.equal(preview.rows.length, 2);
    assert.equal(preview.rows[0]!.error, undefined);
    assert.equal(preview.rows[0]!.modelCount, 2);
    assert.equal(preview.rows[1]!.error, 'INVALID_MODEL_ID');
    await importer.save({ id: preview.id, rows: [preview.rows[0]!.id] });
    assert.deepEqual(
      ((savedConfigs[0]?.models as Array<{ modelId: string }>) ?? []).map((m) => m.modelId),
      ['GPT 5.4 Fast', 'Claude 3.7 Sonnet'],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Gemini URL path guard in anthropic-compat-bridge still blocks space-containing model IDs
  const gemBridge = await startAnthropicCompatBridge({
    connection: makeConnection({ baseUrl: 'http://127.0.0.1:1/v1beta', protocol: 'google-generative-ai' }),
    credentials: { apiKey: 'k' },
    modelId: 'bad model id',
    signal: new AbortController().signal,
  });
  try {
    const resp = await fetch(`${gemBridge.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': gemBridge.token },
      body: JSON.stringify({ model: 'bad model id', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(resp.status, 400);
  } finally {
    await gemBridge.close();
  }
});

// ============================================================================
// R6-12: Antigravity Transient Network Error Classification & Retryability
// ============================================================================

test('R6-12: Antigravity classifies transient network failures as retryable MODEL_UPSTREAM_TEMPORARY when no side effects occurred', async () => {
  for (const msg of [
    'Encountered a network issue connecting to the server, please retry',
    'read tcp: connection reset by peer',
    'stream closed with unexpected EOF',
    'wsarecv: An existing connection was forcibly closed by the remote host',
    'connect ECONNRESET 142.250.1.1:443',
    'request failed with ETIMEDOUT',
  ]) {
    assert.equal(classifyAntigravityError(msg), 'MODEL_UPSTREAM_TEMPORARY', `expected temporary for: ${msg}`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'th-r6-12-agy-'));
  const fakeAgy = join(dir, 'fake-agy');
  const modeFile = join(dir, 'mode.txt');
  writeFileSync(modeFile, 'unexecuted');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, authMethods: [] } }) + '\\n');
  } else if (req.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sess-1' } }) + '\\n');
  } else if (req.method === 'session/prompt') {
    const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
    if (mode === 'after_delta') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'network issue connecting to the server (unexpected EOF)' } }) + '\\n');
  } else if (req.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\\n');
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const agy = createAntigravity(new ChildProcesses(), dir, dir, async () => fakeAgy);
  const conn = makeConnection({
    id: '33333333-3333-4333-8333-333333333333',
    kind: 'antigravity',
    authMode: 'api-key',
    profileId: '44444444-4444-4444-8444-444444444444',
  });
  try {
    // 1. No side effect -> RunError('MODEL_UPSTREAM_TEMPORARY', 'unexecuted', true)
    await assert.rejects(
      () =>
        agy.run({
          connection: conn,
          credentials: { apiKey: 'gem-key' },
          modelId: 'gemini-3-pro-high',
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'hello' }],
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
        err.code === 'MODEL_UPSTREAM_TEMPORARY' &&
        err.outcome === 'unexecuted' &&
        err.retryable === true,
    );

    // 2. After output delta (side effect occurred) -> RunError('MODEL_UPSTREAM_TEMPORARY', 'failed', false)
    writeFileSync(modeFile, 'after_delta');
    await assert.rejects(
      () =>
        agy.run({
          connection: conn,
          credentials: { apiKey: 'gem-key' },
          modelId: 'gemini-3-pro-high',
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'hello' }],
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
        err.code === 'MODEL_UPSTREAM_TEMPORARY' &&
        err.outcome === 'failed' &&
        err.retryable === false,
    );
  } finally {
    agy.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R6-13: createModels() Forwards Live availability Provider into dispatch()
// ============================================================================

test('R6-13: createModels forwards availability provider into dispatch so offline/revoked connections fail over', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-13-'));
  const store = openWorkspace(dir);
  const secrets = memorySecrets();
  const executedConnectionIds: string[] = [];

  const fakePi: Runtime = {
    tools: true,
    async run(input) {
      executedConnectionIds.push(input.connection.id);
      input.sent();
      input.accepted();
      input.delta(`reply-from-${input.connection.id}`);
      return { text: `reply-from-${input.connection.id}` };
    },
  };

  try {
    const connPrimary = makeConnection({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Primary' });
    const connBackup = makeConnection({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Backup' });
    store.put(TABLE.connection, connPrimary);
    store.put(TABLE.connection, connBackup);
    const modelPrimary: Model = {
      id: `${connPrimary.id}:m1`,
      connectionId: connPrimary.id,
      identityEpoch: 1,
      modelId: 'm1',
      modelKey: 'custom/m1',
      name: 'M1',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    };
    const modelBackup: Model = {
      ...modelPrimary,
      id: `${connBackup.id}:m1`,
      connectionId: connBackup.id,
    };
    store.put(TABLE.model, modelPrimary);
    store.put(TABLE.model, modelBackup);
    store.put(TABLE.route, {
      id: 'route-1',
      version: 1,
      name: 'Failover Route',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: connPrimary.id, modelId: 'm1', enabled: true },
        { connectionId: connBackup.id, modelId: 'm1', enabled: true },
      ],
    });

    const unavailable = new Set<string>([connPrimary.id]);
    const models = createModels(store, secrets, {
      runtimeRoot: join(dir, 'rt'),
      dataRoot: dir,
      runtimes: { pi: fakePi },
      startRuntimeUpdateScheduler: false,
      availability: {
        getUnavailableConnectionIds: () => unavailable,
      },
    });

    const makeExec = (runId: string): Execution => ({
      run: {
        id: runId,
        request: {
          requestId: runId,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: {},
          input: { text: 'hello' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'modelRoute', routeId: 'route-1' },
        messages: [{ role: 'user', content: 'hello' }],
        tools: [],
        sessionMode: 'new_ephemeral',
      },
      signal: new AbortController().signal,
      attempt: () => `attempt-${runId}`,
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    const res1 = await models.execute(makeExec('run-1'));
    assert.equal(res1.text, `reply-from-${connBackup.id}`);
    assert.deepEqual(executedConnectionIds, [connBackup.id]);

    // When primary becomes available again, route selects primary
    unavailable.clear();
    const res2 = await models.execute(makeExec('run-2'));
    assert.equal(res2.text, `reply-from-${connPrimary.id}`);
    assert.deepEqual(executedConnectionIds, [connBackup.id, connPrimary.id]);

    // bindHostModelAvailability must NOT map conn.disconnected to HOST_OFFLINE; it must report MODEL_AUTH_REQUIRED
    const connDisconnected = makeConnection({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      name: 'Disconnected OAuth',
      disconnected: true,
    });
    store.put(TABLE.connection, connDisconnected);
    store.put(TABLE.model, {
      ...modelPrimary,
      id: `${connDisconnected.id}:m1`,
      connectionId: connDisconnected.id,
    });
    const hostAvailability = bindHostModelAvailability(models, store);
    assert.equal(
      hostAvailability.getUnavailableConnectionIds?.()
        ? [...hostAvailability.getUnavailableConnectionIds()].includes(connDisconnected.id)
        : false,
      false,
      'conn.disconnected must not be placed in unavailableConnectionIds',
    );
    const resolvedDisconnected = resolveRoute(
      store,
      { kind: 'direct', connectionId: connDisconnected.id, modelId: 'm1' },
      {
        unavailableConnectionIds: new Set(hostAvailability.getUnavailableConnectionIds?.() ?? []),
        revokedConnectionIds: new Set(hostAvailability.getRevokedConnectionIds?.() ?? []),
      },
    );
    assert.equal(resolvedDisconnected.candidates[0]?.reason, 'MODEL_AUTH_REQUIRED');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R6-23: Headers-Only Timeout, Gemini Local Tool Self-Correction,
// Side Question Redaction, Group Compaction Segment Reset, Parallel No-Update
// ============================================================================

test('R6-23a: network.ts endpoint() applies headers timeout, streaming idle watchdog, and full body timeout for non-streaming GET', async () => {
  const openSockets = new Set<import('node:http').ServerResponse>();
  const server = createServer((req, res) => {
    openSockets.add(res);
    res.on('close', () => openSockets.delete(res));
    if (req.url?.includes('slow-headers')) {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      }, 90);
      return;
    }
    if (req.url?.includes('stall-get-body')) {
      // Immediate headers, stalled non-streaming GET body
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"data":[');
      return;
    }
    if (req.url?.includes('stall-stream')) {
      // Immediate SSE headers + first chunk, then indefinite stall
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: first\n\n');
      return;
    }
    // Immediate SSE headers, slow flowing chunks exceeding headersTimeoutMs (30ms) but within streamIdleTimeoutMs (200ms)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: chunk-1\n\n');
    setTimeout(() => {
      if (!res.writableEnded) {
        res.write('data: chunk-2\n\n');
        setTimeout(() => {
          if (!res.writableEnded) {
            res.write('data: chunk-3\n\n');
            res.end();
          }
        }, 45);
      }
    }, 45);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  try {
    // 1. Slow headers exceeding headersTimeoutMs abort cleanly
    await assert.rejects(
      () => endpoint(`http://127.0.0.1:${port}/v1`, 'models?slow-headers=1', {}, { headersTimeoutMs: 25 }),
      (err: unknown) => err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'),
    );

    // 2. Streaming SSE response lasting > headersTimeoutMs succeeds while chunks keep flowing within streamIdleTimeoutMs
    const res = await endpoint(
      `http://127.0.0.1:${port}/v1`,
      'chat/completions',
      {},
      { body: '{}', headersTimeoutMs: 30, streamIdleTimeoutMs: 200 },
    );
    assert.equal(res.status, 200);
    const fullText = await res.text();
    assert.ok(fullText.includes('chunk-1'));
    assert.ok(fullText.includes('chunk-2'));
    assert.ok(fullText.includes('chunk-3'));

    // 3. Stalled SSE stream with no bytes trips streamIdleTimeoutMs watchdog
    const stalledStreamRes = await endpoint(
      `http://127.0.0.1:${port}/v1`,
      'responses?stall-stream=1',
      {},
      { body: '{}', headersTimeoutMs: 100, streamIdleTimeoutMs: 45 },
    );
    assert.equal(stalledStreamRes.status, 200);
    await assert.rejects(
      () => stalledStreamRes.text(),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    );

    // 4. Non-streaming GET body stall trips full request+body timeout
    const stalledGetRes = await endpoint(
      `http://127.0.0.1:${port}/v1`,
      'models?stall-get-body=1',
      {},
      { headersTimeoutMs: 45 },
    );
    assert.equal(stalledGetRes.status, 200);
    await assert.rejects(
      () => stalledGetRes.text(),
      (err: unknown) => err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'),
    );
  } finally {
    for (const r of openSockets) {
      r.destroy();
    }
    server.close();
  }
});

test('R6-23b: pi-proxy extracts Gemini functionCall names and supports local tool-error self-correction', async () => {
  const capturedBodies: Data[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'recovered' }] } }],
      })}\n\n`,
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  const proxy = await piProxy({
    connection: makeConnection({
      baseUrl: `http://127.0.0.1:${port}/v1beta`,
      protocol: 'google-generative-ai',
    }),
    credentials: { apiKey: 'gem-key' },
    modelId: 'gemini-2.5-pro',
    protocol: 'google-generative-ai',
    messages: [{ role: 'user', content: 'Run tool' }],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({ ok: true }),
    ask: async () => ({}),
  });

  try {
    // Turn 1: initial request
    const r1 = await fetch(`${proxy.baseUrl}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: '[tidehand-turn]' }] }],
      }),
    });
    assert.equal(r1.status, 200);
    await r1.text();

    // Turn 2: Gemini local argument validation error on registered tool -> must recover with sanitized error notice
    const r2 = await fetch(`${proxy.baseUrl}/models/gemini-2.5-pro:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [
          { role: 'user', parts: [{ text: '[tidehand-turn]' }] },
          { role: 'model', parts: [{ functionCall: { id: 'gem_fc_1', name: 'read_file', args: {} } }] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'gem_fc_1',
                  name: 'read_file',
                  response: { error: 'Validation failed for tool "read_file": must have required property \'path\'' },
                },
              },
            ],
          },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.equal(capturedBodies.length, 2);
    const turn2Contents = capturedBodies[1]!.contents as Array<{ role: string; parts: Array<Data> }>;
    const respPart = turn2Contents.flatMap((c) => c.parts).find((p) => p.functionResponse);
    assert.ok(respPart, 'Gemini local validation error continuation must be forwarded');
    const respErr = String((respPart!.functionResponse as Data & { response?: Data }).response?.error ?? '');
    assert.ok(respErr.includes('Tool argument validation failed for "read_file"'));
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('R6-23c: side-question redacts inline secrets in quote and earlier turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-23c-'));
  const store = openWorkspace(dir);
  let capturedMessages: Array<{ role: string; content: string }> = [];
  const fakeModels: Models = {
    handlers: {},
    async execute(execution) {
      capturedMessages = execution.prepared.messages.map((m) => ({ role: m.role, content: m.content }));
      return { text: 'safe answer' };
    },
  };
  try {
    store.put('bots', { id: 'bot-1', name: 'Helper', role: 'Assists user', version: 1 });
    const sq = createSideQuestion(store, fakeModels);
    const secretA = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456';
    const secretB = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
    const secretC = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234';

    await sq.ask({
      botId: 'bot-1',
      question: 'What does this mean?',
      quote: `Config used token ${secretA} for request`,
      earlier: [
        {
          question: `Earlier with ${secretB}`,
          answer: `Replied seeing ${secretC}`,
        },
      ],
    });

    const serialized = JSON.stringify(capturedMessages);
    assert.equal(serialized.includes(secretA), false, 'quote secret must be redacted');
    assert.equal(serialized.includes(secretB), false, 'earlier question secret must be redacted');
    assert.equal(serialized.includes(secretC), false, 'earlier answer secret must be redacted');
    assert.ok(serialized.includes('[REDACTED]'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R6-23d: group-chat-history resets turn-context watermarks when harnessEpoch increments after compaction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-23d-'));
  const store = openWorkspace(dir);
  try {
    const manager = createGroupTurnContextManager(store);
    const capSnap = {
      permissionPolicy: 'ask',
      allowShell: false,
      byId: {},
      fingerprint: 'cap-1',
      items: [],
    } as unknown as CapabilitySnapshot;
    // Initial turn settles at harnessEpoch 0 -> advanceGroupBotCursor stamps turnContextHarnessEpoch = 0
    const settledCursor: GroupBotCursor = advanceGroupBotCursor(
      { lastDeliveredSeq: 0, summaryVersion: 0, harnessEpoch: 0, rosterFingerprint: 'r-old' },
      { nextCursorSeq: 2, deliveredSeqs: [1, 2], rosterFingerprint: 'r-old' },
      3,
    );
    assert.equal(settledCursor.turnContextHarnessEpoch, 0);

    // Turn 2 (same compaction segment, harnessEpoch 0) emits roster delta and commits watermark
    const turn2Sections = manager.prepare('run-t2', {
      botId: 'bot-a',
      groupChatId: 'grp-1',
      groupSessionId: 'gs-1',
      cursor: settledCursor,
      currentMemoryEpoch: 1,
      localToday: '2026-12-08',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['Alice', 'Bob'],
      rosterFingerprint: 'r-new',
      capabilitySnapshot: capSnap,
      workspaceInstructionsDeltaLines: [],
    });
    assert.equal(
      turn2Sections.some((s) => s.kind === 'roster_delta'),
      true,
    );
    manager.settle('run-t2', 'succeeded');

    // Same segment, same roster -> deduped (no repeat delta)
    const repeatSections = manager.prepare('run-t2b', {
      botId: 'bot-a',
      groupChatId: 'grp-1',
      groupSessionId: 'gs-1',
      cursor: settledCursor,
      currentMemoryEpoch: 1,
      localToday: '2026-12-08',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['Alice', 'Bob'],
      rosterFingerprint: 'r-new',
      capabilitySnapshot: capSnap,
      workspaceInstructionsDeltaLines: [],
    });
    assert.equal(repeatSections.length, 0);

    // Compaction bumps harnessEpoch to 1 while turnContextHarnessEpoch stays 0 -> sameCompactionSegment becomes false!
    const compactedCursor: GroupBotCursor = { ...settledCursor, harnessEpoch: 1 };
    const postCompactSections = buildGroupResumedTurnContextSections({
      store,
      botId: 'bot-a',
      groupChatId: 'grp-1',
      groupSessionId: 'gs-1',
      cursor: compactedCursor,
      currentMemoryEpoch: 1,
      localToday: '2026-12-08',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['Alice', 'Bob'],
      rosterFingerprint: 'r-new',
      capabilitySnapshot: capSnap,
      workspaceInstructionsDeltaLines: [],
    });
    // Because sameCompactionSegment is false after compaction, resumed-only deltas are suppressed cleanly (reset segment)
    assert.equal(postCompactSections.sections.length, 0);

    // Failed turn after compaction must NOT advance lastEpochByStateKey before commit, so retry still sees sameCompactionSegment=false
    const legacyCursorEpoch0: GroupBotCursor = {
      lastDeliveredSeq: 2,
      summaryVersion: 0,
      harnessEpoch: 0,
      rosterFingerprint: 'r-legacy',
    };
    manager.prepare('run-legacy-1', {
      botId: 'bot-b',
      groupChatId: 'grp-2',
      groupSessionId: 'gs-2',
      cursor: legacyCursorEpoch0,
      currentMemoryEpoch: 1,
      localToday: '2026-12-08',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['Alice', 'Bob'],
      rosterFingerprint: 'r-legacy-v2',
      capabilitySnapshot: capSnap,
      workspaceInstructionsDeltaLines: [],
    });
    manager.settle('run-legacy-1', 'succeeded');

    // Compaction bumps harnessEpoch to 1 (without turnContextHarnessEpoch); first attempt fails
    const legacyCompactedCursor: GroupBotCursor = { ...legacyCursorEpoch0, harnessEpoch: 1 };
    const failedPostCompact = manager.prepare('run-legacy-fail', {
      botId: 'bot-b',
      groupChatId: 'grp-2',
      groupSessionId: 'gs-2',
      cursor: legacyCompactedCursor,
      currentMemoryEpoch: 1,
      localToday: '2026-12-08',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['Alice', 'Bob', 'Charlie'],
      rosterFingerprint: 'r-legacy-v3',
      capabilitySnapshot: capSnap,
      workspaceInstructionsDeltaLines: [],
    });
    assert.equal(failedPostCompact.length, 0);
    manager.settle('run-legacy-fail', 'failed');

    // Retry after failed post-compaction turn must STILL see sameCompactionSegment=false (suppressing resumed-only roster_delta)
    const retryPostCompact = manager.prepare('run-legacy-retry', {
      botId: 'bot-b',
      groupChatId: 'grp-2',
      groupSessionId: 'gs-2',
      cursor: legacyCompactedCursor,
      currentMemoryEpoch: 1,
      localToday: '2026-12-08',
      essentialPool: [],
      searchableCount: 0,
      memoryAllowed: false,
      nowMs: Date.now(),
      rosterLines: ['Alice', 'Bob', 'Charlie'],
      rosterFingerprint: 'r-legacy-v3',
      capabilitySnapshot: capSnap,
      workspaceInstructionsDeltaLines: [],
    });
    assert.equal(
      retryPostCompact.some((s) => s.kind === 'roster_delta'),
      false,
      'failed post-compaction turn must not advance lastEpochByStateKey before commit',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R6-23e: flow-dag-runner suppresses [[no-update]]-only parallel step headers when silentWhenNoUpdate is enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-23e-'));
  const store = openWorkspace(dir);
  try {
    const streamedSteps: Array<{ stepId: string; chunk: string }> = [];
    const runRecord: Run = {
      id: 'flow-run-1',
      request: {
        requestId: 'flow-run-1',
        trigger: 'schedule',
        executor: { kind: 'flow', id: 'flow-1' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put('runs', runRecord);
    const runsStub = {
      get: (id: string) => store.get<Run>('runs', id),
      patch: () => {},
    } as unknown as Runs;

    const deltas: string[] = [];
    const execution: Execution = {
      run: runRecord,
      prepared: {
        messages: [{ role: 'system', content: 'Flow system' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: {
          flowId: 'flow-1',
          flowName: 'Quiet Parallel Flow',
          silentWhenNoUpdate: true,
          steps: [
            { id: 'root', kind: 'prompt', title: 'Root', instruction: 'Start', required: true },
            { id: 'step-a', kind: 'prompt', title: 'Check A', instruction: 'Check A', required: true },
            { id: 'step-b', kind: 'prompt', title: 'Check B', instruction: 'Check B', required: true },
          ],
          edges: [
            { id: 'e1', from: 'root', to: 'step-a' },
            { id: 'e2', from: 'root', to: 'step-b' },
          ],
        },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      delta: (chunk) => deltas.push(chunk),
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    };

    const result = await executeDagFlow({
      store,
      runs: runsStub,
      execution,
      executeModelStep: async (stepExec) => {
        const stepId = String(stepExec.prepared.metadata?.activeDagStepId ?? '');
        const text =
          stepId === 'root' ? 'Started' : stepId === 'step-a' ? '[[no-update]]' : 'Substantive finding from B';
        stepExec.delta(text);
        return { text };
      },
      streamHooks: {
        onStepDelta(ev) {
          streamedSteps.push({ stepId: ev.stepId, chunk: ev.chunk });
        },
        hasStreamedToExecution(stepId) {
          return stepId ? streamedSteps.some((s) => s.stepId === stepId) : streamedSteps.length > 0;
        },
      },
    });

    assert.equal(result.status, 'succeeded');
    assert.equal(
      streamedSteps.some((s) => s.stepId === 'step-a'),
      false,
      '[[no-update]] parallel step must not flush',
    );
    assert.equal(
      streamedSteps.some((s) => s.stepId === 'step-b'),
      true,
      'substantive parallel step must flush',
    );
    assert.equal(result.text, 'Substantive finding from B');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R6-24: Claude Pre-Resume .jsonl Repair + connectClaudeSetupToken Validation
// ============================================================================

test('R6-24: inspectAndRepairClaudeSessionJsonl repairs dangling tool_use with .bak backup, wires into createClaude resume, and connectClaudeSetupToken validates token format', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r6-24-'));
  try {
    const configDir = join(dir, 'claude-profile');
    const projectDir = join(configDir, 'projects', '-tmp-work');
    mkdirSync(projectDir, { recursive: true });
    const sessionId = 'sess-interrupted-1';
    const jsonlPath = join(projectDir, `${sessionId}.jsonl`);

    const completeTurn1 = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Turn 1' } }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_ok', name: 'Read', input: {} }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_ok', content: 'file content' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done 1' }] },
      }),
    ];
    const danglingTurn2 = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Turn 2' } }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_dangling', name: 'Bash', input: {} }] },
      }),
    ];
    const originalContent = `${[...completeTurn1, ...danglingTurn2].join('\n')}\n`;
    writeFileSync(jsonlPath, originalContent, 'utf8');

    const repaired = await inspectAndRepairClaudeSessionJsonl({ configDir, sessionId, cwd: '/tmp/work' });
    assert.equal(repaired.status, 'repaired');
    if (repaired.status === 'repaired') {
      assert.deepEqual(repaired.danglingToolUseIds, ['tu_dangling']);
      assert.equal(repaired.removedLines, 1);
      assert.equal(readFileSync(repaired.backupPath, 'utf8'), originalContent);
      const afterLines = readFileSync(jsonlPath, 'utf8').trim().split('\n');
      assert.equal(afterLines.length, 5);
      assert.equal(
        afterLines.some((l) => l.includes('tu_dangling')),
        false,
      );
      assert.equal(
        afterLines.some((l) => l.includes('tu_ok')),
        true,
      );
    }

    // Re-running on repaired file reports clean
    const clean = await inspectAndRepairClaudeSessionJsonl({ configDir, sessionId, cwd: '/tmp/work' });
    assert.equal(clean.status, 'clean');

    // Historical isSidechain=true unmatched tool_use & earlier cancelled turn followed by healthy turns are NOT truncated
    const historySessionId = 'sess-historical-and-sidechain';
    const historyJsonlPath = join(projectDir, `${historySessionId}.jsonl`);
    const historyContent = `${[
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Old cancelled turn' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_old_cancelled', name: 'Bash', input: {} }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_sidechain', name: 'Read', input: {} }] },
      }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Healthy Turn 2' } }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Healthy Reply 2' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_sidechain_tail', name: 'Glob', input: {} }],
        },
      }),
    ].join('\n')}\n`;
    writeFileSync(historyJsonlPath, historyContent, 'utf8');
    const historyCheck = await inspectAndRepairClaudeSessionJsonl({
      configDir,
      sessionId: historySessionId,
      cwd: '/tmp/work',
    });
    assert.equal(historyCheck.status, 'clean');
    assert.equal(readFileSync(historyJsonlPath, 'utf8'), historyContent);

    // Write failure before rename (e.g. backupPath occupied by a directory) preserves original .jsonl intact
    const failWriteId = 'sess-write-failure';
    const failWritePath = join(projectDir, `${failWriteId}.jsonl`);
    writeFileSync(failWritePath, originalContent, 'utf8');
    mkdirSync(`${failWritePath}.bak`, { recursive: true });
    const failedRepair = await inspectAndRepairClaudeSessionJsonl({
      configDir,
      sessionId: failWriteId,
      cwd: '/tmp/work',
    });
    assert.equal(failedRepair.status, 'failed');
    assert.equal(readFileSync(failWritePath, 'utf8'), originalContent);

    // Concurrent repairs on the same .jsonl serialize cleanly without corruption
    const concurrentId = 'sess-concurrent-repair';
    const concurrentPath = join(projectDir, `${concurrentId}.jsonl`);
    writeFileSync(concurrentPath, originalContent, 'utf8');
    const [rA, rB] = await Promise.all([
      inspectAndRepairClaudeSessionJsonl({ configDir, sessionId: concurrentId, cwd: '/tmp/work' }),
      inspectAndRepairClaudeSessionJsonl({ configDir, sessionId: concurrentId, cwd: '/tmp/work' }),
    ]);
    assert.deepEqual([rA.status, rB.status].sort(), ['clean', 'repaired']);
    assert.equal(readFileSync(concurrentPath, 'utf8').includes('tu_dangling'), false);

    // File with ONLY a dangling turn at line 0 returns unrepairable and leaves file intact
    const unrepairableId = 'sess-unrepairable';
    const unrepairablePath = join(projectDir, `${unrepairableId}.jsonl`);
    const singleDangling = `${JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_only', name: 'Bash', input: {} }] },
    })}\n`;
    writeFileSync(unrepairablePath, singleDangling, 'utf8');
    const unrep = await inspectAndRepairClaudeSessionJsonl({ configDir, sessionId: unrepairableId });
    assert.equal(unrep.status, 'unrepairable');
    assert.equal(readFileSync(unrepairablePath, 'utf8'), singleDangling);

    // Pre-resume wiring inside createClaude().run() repairs dangling jsonl before starting CLI
    const profileId = '55555555-5555-4555-8555-555555555555';
    const runtimeRoot = join(dir, 'claude-rt');
    const resumeProjDir = join(runtimeRoot, profileId, 'projects', '-work');
    mkdirSync(resumeProjDir, { recursive: true });
    const resumeSessionId = 'sess-pre-resume';
    const resumeJsonl = join(resumeProjDir, `${resumeSessionId}.jsonl`);
    writeFileSync(resumeJsonl, originalContent, 'utf8');

    const fakeClaudeBin = join(dir, 'fake-claude');
    writeFileSync(
      fakeClaudeBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const contentAtStart = fs.readFileSync(${JSON.stringify(resumeJsonl)}, 'utf8');
const hasDangling = contentAtStart.includes('tu_dangling');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', session_id: ${JSON.stringify(resumeSessionId)}, result: hasDangling ? 'STILL_BROKEN' : 'REPAIRED_BEFORE_START' }) + '\\n');
    process.exit(0);
  }
});
`,
    );
    chmodSync(fakeClaudeBin, 0o755);

    const claude = createClaude(new ChildProcesses(), runtimeRoot, undefined, async () => fakeClaudeBin);
    const out = await claude.run({
      connection: makeConnection({
        id: '66666666-6666-4666-8666-666666666666',
        kind: 'claude',
        authMode: 'subscription',
        profileId,
      }),
      credentials: {},
      modelId: 'claude-sonnet-5',
      sessionMode: 'resume_owned',
      handle: resumeSessionId,
      messages: [{ role: 'user', content: 'Continue' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(out.text, 'REPAIRED_BEFORE_START');

    // connectClaudeSetupToken rejects tokens missing sk-ant- prefix or containing malformed characters
    const store = openWorkspace(join(dir, 'ws'));
    const secrets = memorySecrets();
    try {
      const models = createModels(store, secrets, {
        runtimeRoot: join(dir, 'models-rt'),
        dataRoot: dir,
        startRuntimeUpdateScheduler: false,
      });
      await assert.rejects(
        async () => {
          await models.handlers['models.connectClaudeSetupToken']!({ token: 'not-a-claude-token-at-all-123456' });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      await assert.rejects(
        async () => {
          await models.handlers['models.connectClaudeSetupToken']!({ token: 'sk-ant-bad$char!token1234567890' });
        },
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
      );
      const okConn = (await models.handlers['models.connectClaudeSetupToken']!({
        token: 'sk-ant-oat01-valid-setup-token-1234567890abcdef',
      })) as Data;
      assert.equal(okConn.kind, 'claude');
      assert.equal(okConn.authStatus, 'passed');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
