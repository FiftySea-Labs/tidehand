import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import type { Data, Models, PreparedRun, Run } from '../../shared/host';
import {
  createSystemSegments,
  promptBlock,
  renderSystemSegments,
  splitSystemSegmentsForCache,
} from '../context/segments';
import { createDomains } from '../domains';
import { HARNESS_NO_UI_TOOLS_FALLBACK_NOTE } from '../policy/rich-output-prompt';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  applyAnthropicPromptCaching,
  buildAnthropicSystemBlocks,
  MAX_ANTHROPIC_CACHE_BREAKPOINTS,
  stripAnthropicCacheControl,
} from './anthropic-prompt-cache';
import { resolvePromptCacheKey, resolveRuntimeSystemSegments } from './dispatch';
import { piProxy } from './pi-proxy';
import type { Connection } from './types';

function countAnthropicBreakpoints(payload: Data): number {
  let count = 0;
  if (payload.cache_control) count += 1;
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (block && typeof block === 'object' && (block as Data).cache_control) count += 1;
    }
  }
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (tool && typeof tool === 'object' && (tool as Data).cache_control) count += 1;
    }
  }
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const content = (msg as Data).content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && typeof part === 'object' && (part as Data).cache_control) count += 1;
        }
      }
    }
  }
  return count;
}

test('PR 1: applyAnthropicPromptCaching splits stable+context from volatile and enforces <=4 breakpoints across tools, system, and trailing user turns', () => {
  const segments = createSystemSegments({
    stable: [promptBlock('flow:anchor', 'anchor', 'Flow discipline anchor.')],
    context: [promptBlock('flow:spec', 'flow_spec', 'Goal: produce weekly digest.')],
    volatile: [
      promptBlock('flow:output_dir', 'volatile_output_dir', 'Isolated run output directory: /tmp/run-uuid-123'),
      promptBlock('flow:clock', 'volatile_clock', 'Host clock at run start: 2026-12-06 12:00:00'),
    ],
  });
  const builtSystem = buildAnthropicSystemBlocks({
    systemSegments: segments,
    systemText: renderSystemSegments(segments),
  });
  assert.equal(builtSystem.blocks?.length, 2);
  assert.equal(builtSystem.cacheableBlockIndex, 0);

  const basePayload: Data = {
    model: 'claude-sonnet-4-5',
    system: builtSystem.blocks,
    tools: [
      { name: 'read_file', input_schema: { type: 'object', properties: {} } },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
    messages: [
      { role: 'user', content: 'Turn 1 prompt' },
      { role: 'assistant', content: 'Turn 1 answer' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Turn 2 with screenshot' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      },
      { role: 'assistant', content: 'Turn 2 answer' },
      { role: 'user', content: 'Turn 3 prompt' },
    ],
  };

  const { payload, breakpointsApplied } = applyAnthropicPromptCaching(basePayload, {
    enabled: true,
    cacheableSystemBlockIndex: builtSystem.cacheableBlockIndex,
  });

  assert.equal(breakpointsApplied, MAX_ANTHROPIC_CACHE_BREAKPOINTS);
  assert.equal(countAnthropicBreakpoints(payload), MAX_ANTHROPIC_CACHE_BREAKPOINTS);

  // Tools tail gets a breakpoint, earlier tool does not
  const tools = payload.tools as Data[];
  assert.equal(tools[0]?.cache_control, undefined);
  assert.deepEqual(tools[1]?.cache_control, { type: 'ephemeral' });

  // System block 0 (stable+context) gets breakpoint, block 1 (volatile) never does
  const sysBlocks = payload.system as Data[];
  assert.deepEqual(sysBlocks[0]?.cache_control, { type: 'ephemeral' });
  assert.equal(sysBlocks[1]?.cache_control, undefined);
  assert.match(String(sysBlocks[1]?.text), /Isolated run output directory/);

  // Turn 1 user is untouched; Turn 2 (penultimate multimodal user) marks its trailing image block so both text & image are cached; Turn 3 (last user) promoted & marked
  const msgs = payload.messages as Data[];
  assert.equal(msgs[0]?.content, 'Turn 1 prompt');
  const turn2Blocks = msgs[2]?.content as Data[];
  assert.equal(turn2Blocks[0]?.cache_control, undefined);
  assert.deepEqual(turn2Blocks[1]?.cache_control, { type: 'ephemeral' });
  const turn3Blocks = msgs[4]?.content as Data[];
  assert.deepEqual(turn3Blocks, [{ type: 'text', text: 'Turn 3 prompt', cache_control: { type: 'ephemeral' } }]);

  // Strip helper removes every breakpoint cleanly while preserving tools & system blocks
  const stripped = stripAnthropicCacheControl(payload);
  assert.equal(countAnthropicBreakpoints(stripped), 0);
  assert.equal((stripped.tools as Data[]).length, 2);
  assert.equal((stripped.system as Data[]).length, 2);
});

test('PR 1: piProxy sends multi-block Anthropic breakpoints, steps down on 400 without dropping web_search first, and forwards ChatGPT SIWC prompt_cache_key + session-id', async () => {
  const recorded: Array<{ url: string; headers: IncomingHttpHeaders; body: Data }> = [];
  let anthropicAttempt = 0;

  const mockUpstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
      recorded.push({ url: req.url ?? '', headers: req.headers, body: parsed });

      if (req.url?.endsWith('/v1/messages')) {
        anthropicAttempt += 1;
        // First attempt rejects cache_control with 400 to test stepped fallback preserving web_search
        if (anthropicAttempt === 1) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":{"type":"invalid_request_error","message":"cache_control unsupported"}}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 80 },
          }),
        );
        return;
      }

      // ChatGPT SIWC responses endpoint
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"type":"response.completed","response":{"id":"r1","output":[],"usage":{"input_tokens":50,"output_tokens":5}}}\n\n',
      );
    });
  });

  await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockUpstream.address();
  assert.ok(addr && typeof addr !== 'string');
  const upstreamBase = `http://127.0.0.1:${addr.port}`;

  try {
    // 1) Anthropic direct with SystemSegments + multi-turn user history + native web_search
    const segments = createSystemSegments({
      stable: [promptBlock('s1', 'anchor', 'Stable instructions')],
      context: [promptBlock('c1', 'memory', 'Frozen memory block')],
      volatile: [promptBlock('v1', 'volatile_clock', 'Host clock at run start: 2026-12-06 12:00:00')],
    });
    const anthConn: Connection = {
      id: 'conn-anth-1',
      version: 1,
      name: 'Anthropic Direct',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: upstreamBase,
      presetId: 'anthropic-api',
      protocol: 'anthropic-messages',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const anthProxy = await piProxy({
      connection: anthConn,
      modelId: 'claude-sonnet-4-5',
      protocol: 'anthropic-messages',
      allowWebSearch: true,
      credentials: { apiKey: 'test-anth-key' },
      messages: [
        { role: 'system', content: renderSystemSegments(segments) },
        { role: 'user', content: 'First user turn' },
        { role: 'assistant', content: 'First reply' },
        { role: 'user', content: 'Second user turn' },
      ],
      systemSegments: segments,
      tools: [],
      sessionMode: 'resume_owned',
      promptCacheKey: 'th_bot_session_abc',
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
    try {
      const resp = await fetch(`${anthProxy.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1024, messages: [] }),
      });
      assert.equal(resp.status, 200);
      await resp.text();
    } finally {
      anthProxy.close();
    }

    assert.equal(recorded.length, 2, 'Anthropic should retry once after stripping cache_control');
    const firstAnth = recorded[0]!.body;
    const secondAnth = recorded[1]!.body;

    // First attempt has split system (cache_control only on block 0), tools tail, and last 2 user turns = 4 breakpoints
    assert.equal(countAnthropicBreakpoints(firstAnth), 4);
    const firstSys = firstAnth.system as Data[];
    assert.equal(firstSys.length, 2);
    assert.deepEqual(firstSys[0]?.cache_control, { type: 'ephemeral' });
    assert.equal(firstSys[1]?.cache_control, undefined);
    assert.ok(Array.isArray(firstAnth.tools) && firstAnth.tools.length === 1);

    // Second attempt strips cache_control while preserving native web_search tool!
    assert.equal(countAnthropicBreakpoints(secondAnth), 0);
    assert.ok(Array.isArray(secondAnth.tools) && secondAnth.tools.length === 1, 'fallback must keep web_search tool');

    // 2) ChatGPT SIWC forwards prompt_cache_key in body and session-id affinity header
    const siwcConn: Connection = {
      id: 'conn-siwc-1',
      version: 1,
      name: 'ChatGPT Plus',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: upstreamBase,
      presetId: CHATGPT_SIWC_PRESET_ID,
      protocol: 'openai-responses',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const siwcProxy = await piProxy({
      connection: siwcConn,
      modelId: 'gpt-5.4',
      protocol: 'openai-responses',
      credentials: { apiKey: 'test-siwc-token' },
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello SIWC' },
      ],
      tools: [],
      sessionMode: 'resume_owned',
      promptCacheKey: 'th_siwc_key_987654',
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
    try {
      const resp = await fetch(`${siwcProxy.baseUrl}/responses`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4', input: [], stream: true }),
      });
      assert.equal(resp.status, 200);
      await resp.text();
    } finally {
      siwcProxy.close();
    }

    assert.equal(recorded.length, 3);
    const siwcReq = recorded[2]!;
    assert.equal(siwcReq.body.prompt_cache_key, 'th_siwc_key_987654');
    assert.equal(siwcReq.headers['session-id'], 'th_siwc_key_987654');
  } finally {
    mockUpstream.close();
  }
});

test('PR 1: BOT/Group frozen memory, user profile, and compaction summary live in cacheable context tier; Flow DAG condition clears systemSegments and gets isolated cache key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wire-cache-p1-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, 'AGENTS.md'), 'Keep outputs structured.\n', 'utf8');

  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  const captured: Array<{ run: Run; prepared: PreparedRun }> = [];

  const models: Models = {
    handlers: {},
    async execute(execution) {
      captured.push({ run: execution.run, prepared: execution.prepared });
      if (execution.prepared.metadata?.dagStepKind === 'condition') {
        return { text: '{"branch":"yes","reason":"ready"}' };
      }
      return { text: 'done' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    // 1) BOT with profile + confirmed memory -> frozen blocks must land in cacheablePrefix
    const bot = domains.handlers['bots.save']!({
      name: 'Memory Cache Bot',
      role: 'Architect',
      workspacePath: wsDir,
    }) as { id: string };
    domains.handlers['profile.save']!({ text: 'Prefers concise diffs.' });
    domains.handlers['memory.save']!({ botId: bot.id, text: 'Always run tests before merging.' });

    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'p1-bot-mem-1',
      text: 'Check memory tier placement',
    }) as { runId: string; sessionId: string };
    assert.equal((await runtime.runs.wait(sent.runId)).status, 'succeeded');

    const botPrepared = captured.at(-1)!.prepared;
    assert.ok(botPrepared.systemSegments);
    const botSplit = splitSystemSegmentsForCache(botPrepared.systemSegments);
    assert.match(botSplit.cacheablePrefix, /Prefers concise diffs\./);
    assert.match(botSplit.cacheablePrefix, /Always run tests before merging\./);
    assert.doesNotMatch(botSplit.volatileSuffix, /Prefers concise diffs\./);
    assert.doesNotMatch(botSplit.volatileSuffix, /Always run tests before merging\./);
    assert.equal(renderSystemSegments(botPrepared.systemSegments), botPrepared.messages[0]?.content);

    // Sync helper checks: exact match, no-UI fallback appends to volatile, handoff rewrite clears segments
    assert.equal(resolveRuntimeSystemSegments(botPrepared, botPrepared.messages), botPrepared.systemSegments);
    const withNoUi = [
      {
        role: 'system' as const,
        content: `${botPrepared.messages[0]!.content}\n\n${HARNESS_NO_UI_TOOLS_FALLBACK_NOTE}`,
      },
      ...botPrepared.messages.slice(1),
    ];
    const syncedNoUi = resolveRuntimeSystemSegments(botPrepared, withNoUi);
    assert.ok(syncedNoUi);
    assert.equal(
      splitSystemSegmentsForCache(syncedNoUi).cacheablePrefix,
      botSplit.cacheablePrefix,
      'no-UI fallback note must append to volatile tier without mutating cacheablePrefix',
    );
    const handoffRewritten = [{ role: 'system' as const, content: 'Work with the current user input.' }];
    assert.equal(resolveRuntimeSystemSegments(botPrepared, handoffRewritten), undefined);

    // 2) Flow DAG with instruction -> LLM condition -> instruction
    const flow = domains.handlers['flows.save']!({
      name: 'DAG Cache Key Flow',
      goal: 'Verify DAG cache keys and condition systemSegments isolation',
      executionMode: 'dag',
      steps: [
        { id: 's1', title: 'Draft', kind: 'instruction', instruction: 'Draft summary.' },
        {
          id: 'c1',
          title: 'Check',
          kind: 'condition',
          conditionExpr: 'Is draft ready to publish?',
          instruction: 'Evaluate readiness',
        },
        { id: 's2', title: 'Publish', kind: 'instruction', instruction: 'Publish summary.' },
      ],
      edges: [
        { id: 'e1', from: 's1', to: 'c1' },
        { id: 'e2', from: 'c1', to: 's2', branch: 'yes' },
      ],
      output: 'Published summary',
      completion: 'Done',
    }) as { id: string };

    const flowStart = domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'p1-flow-dag-1' }) as {
      runId: string;
    };
    const flowRun = await runtime.runs.wait(flowStart.runId);
    assert.equal(flowRun.status, 'succeeded');

    const dagCalls = captured.filter((entry) => entry.run.id === flowStart.runId);
    assert.equal(dagCalls.length, 3);
    const [step1Call, condCall, step2Call] = dagCalls as [
      { run: Run; prepared: PreparedRun },
      { run: Run; prepared: PreparedRun },
      { run: Run; prepared: PreparedRun },
    ];

    // Step 1 and Step 2 share identical Flow promptCacheKey & valid synchronized systemSegments
    const key1 = resolvePromptCacheKey(step1Call.run, step1Call.prepared, undefined);
    const keyCond = resolvePromptCacheKey(condCall.run, condCall.prepared, undefined);
    const key2 = resolvePromptCacheKey(step2Call.run, step2Call.prepared, undefined);
    assert.ok(key1?.startsWith('th_flow_') && key1.length <= 64);
    assert.equal(key1, key2, 'DAG instruction steps within the Flow must share the same prompt_cache_key');
    assert.ok(keyCond?.startsWith('th_fcond_') && keyCond !== key1);

    assert.ok(step1Call.prepared.systemSegments);
    assert.deepEqual(
      condCall.prepared.systemSegments?.stable.map((b) => b.id),
      ['flow:condition'],
      'condition step must replace inherited Flow systemSegments with its dedicated flow:condition segment',
    );
    assert.deepEqual(condCall.prepared.systemSegments?.context, []);
    assert.deepEqual(condCall.prepared.systemSegments?.volatile, []);
    assert.deepEqual(
      resolveRuntimeSystemSegments(condCall.prepared, condCall.prepared.messages),
      condCall.prepared.systemSegments,
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
