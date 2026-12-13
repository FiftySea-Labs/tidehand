import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Run, type ToolDefinition } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { parseToolArguments, toolCallSchema } from '../domains/tool-registry';
import {
  isSameEcosystemDomain,
  recordRunBrowserAuthRequired,
  recordRunSucceededMcpDomain,
  resolveSettledGuardrailNotices,
} from '../policy/run-guardrails';
import { dispatch } from './dispatch';
import { createLeakedToolMarkupStreamFilter, sanitizeLeakedToolMarkup } from './leaked-tool-markup';
import { piProxy } from './pi-proxy';
import { resolve, TABLE } from './routes';
import { attachStepRelaySnapshot, buildStepRelayMessages, buildStepRelaySnapshot } from './step-relay';
import {
  isTransientSseApiError,
  isTransientUpstreamHttpStatus,
  parseBoundedRetryAfterMs,
  probePreOutputSseStream,
} from './stream-resilience';
import { RunError, type Connection, type Model, type Route } from './types';

function makeStoreWithRoute(
  dir: string,
  options: {
    autoFallback: boolean;
    automatic?: boolean;
    handoffPolicy?: 'ask_on_cross_provider' | 'strict_always_ask';
  },
) {
  const store = openWorkspace(dir);
  if (options.handoffPolicy) {
    store.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: options.handoffPolicy });
  }
  const conns: Array<{ id: string; name: string; modelId: string; presetId: string }> = [
    { id: 'conn-mm', name: 'MiniMax', modelId: 'MiniMax-M3.1-Flash', presetId: 'minimax-cn' },
    { id: 'conn-ds', name: 'DeepSeek', modelId: 'deepseek-flash', presetId: 'deepseek' },
  ];
  for (const c of conns) {
    store.put<Connection>(TABLE.connection, {
      id: c.id,
      version: 1,
      name: c.name,
      kind: 'pi',
      presetId: c.presetId,
      baseUrl: c.presetId === 'minimax-cn' ? 'https://api.minimaxi.com/v1' : 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
      authMode: 'api-key',
      poolMode: 'pooled',
      acceptTasks: true,
      enabled: true,
      identityEpoch: 1,
      createdAt: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put<Model>(TABLE.model, {
      id: `${c.id}:${c.modelId}`,
      connectionId: c.id,
      identityEpoch: 1,
      modelId: c.modelId,
      modelKey: `${c.presetId}/${c.modelId}`,
      name: c.modelId,
      source: 'manual',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    });
  }
  store.put<Route>(TABLE.route, {
    id: 'route-md',
    version: 1,
    name: 'M+D',
    kind: 'modelRoute',
    strategy: 'order',
    enabled: true,
    automatic: options.automatic,
    autoFallback: options.autoFallback,
    candidates: conns.map((c) => ({ connectionId: c.id, modelId: c.modelId, enabled: true })),
  });
  return store;
}

function makeScheduledRun(id: string): Run {
  return {
    id,
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: `req-${id}`,
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      trigger: 'schedule',
      origin: { scheduleId: 'sched-1', sourceLabel: 'Daily Digest' },
      input: { instruction: 'Write pages to Notion' },
    },
  };
}

test('A1: custom route with autoFallback=true crosses providers under default handoff policy without approval, while automatic route still asks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-a1-'));
  try {
    // 1. Custom route (automatic=false, autoFallback=true) under default policy -> seamlessly switches MiniMax -> DeepSeek.
    const storeCustom = makeStoreWithRoute(join(dir, 'custom'), { autoFallback: true, automatic: false });
    let askCount = 0;
    const tried: string[] = [];
    try {
      const res = await dispatch(
        storeCustom,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              tried.push(input.modelId);
              input.sent();
              if (input.modelId === 'MiniMax-M3.1-Flash') {
                throw new RunError('MODEL_RATE_LIMITED', 'unexecuted', true);
              }
              input.accepted();
              return { text: 'DeepSeek completed' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-a1-custom'),
          prepared: {
            messages: [{ role: 'user', content: 'Run digest' }],
            selection: { kind: 'modelRoute', routeId: 'route-md' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => `att-${tried.length + 1}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => {
            askCount += 1;
            return { decision: 'deny' };
          },
        },
      );
      assert.equal(res.text, 'DeepSeek completed');
      assert.deepEqual(tried, ['MiniMax-M3.1-Flash', 'deepseek-flash']);
      assert.equal(askCount, 0);
    } finally {
      storeCustom.close();
    }

    // 2. Automatic system route (automatic=true, autoFallback=true) -> still marks cross-provider candidates needs_handoff.
    const storeAuto = makeStoreWithRoute(join(dir, 'auto'), { autoFallback: true, automatic: false });
    try {
      const autoRoute = storeAuto.get<Route>(TABLE.route, 'route-md')!;
      const resolvedAuto = resolve(
        storeAuto,
        { kind: 'modelRoute', routeId: 'route-md' },
        {
          draft: { ...autoRoute, automatic: true },
          handoffPolicy: 'ask_on_cross_provider',
        },
      );
      const deepseekCandidate = resolvedAuto.candidates.find((c) => c.connectionId === 'conn-ds');
      assert.equal(deepseekCandidate?.status, 'needs_handoff');
      assert.equal(deepseekCandidate?.reason, 'MODEL_HANDOFF_REQUIRED');

      // And strict_always_ask still blocks custom route cross-provider auto-fallback via dispatch ask().
      storeAuto.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: 'strict_always_ask' });
      let strictAsks = 0;
      await assert.rejects(
        dispatch(
          storeAuto,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                input.sent();
                throw new RunError('MODEL_RATE_LIMITED', 'unexecuted', true);
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-a1-strict'),
            prepared: {
              messages: [{ role: 'user', content: 'Run digest' }],
              selection: { kind: 'modelRoute', routeId: 'route-md' },
              sessionMode: 'new_ephemeral',
              tools: [],
            },
            signal: new AbortController().signal,
            attempt: () => 'att-strict',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => {
              strictAsks += 1;
              return { decision: 'deny' };
            },
          },
        ),
        { code: 'MODEL_HANDOFF_DENIED' },
      );
      assert.equal(strictAsks, 1);
    } finally {
      storeAuto.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A2: stream-resilience helpers and piProxy retry mid-turn HTTP 500 and pre-output SSE api_error without duplicating step-1 tools', async (t) => {
  assert.equal(isTransientUpstreamHttpStatus(500), true);
  assert.equal(isTransientUpstreamHttpStatus(502), true);
  assert.equal(isTransientUpstreamHttpStatus(503), true);
  assert.equal(isTransientUpstreamHttpStatus(529), true);
  assert.equal(isTransientUpstreamHttpStatus(400), false);
  assert.equal(isTransientUpstreamHttpStatus(429), false);

  assert.equal(parseBoundedRetryAfterMs('2', 5_000), 2_000);
  assert.equal(parseBoundedRetryAfterMs('120', 5_000), 5_000);
  assert.equal(parseBoundedRetryAfterMs('invalid', 5_000), undefined);

  assert.equal(
    isTransientSseApiError({ type: 'error', error: { type: 'api_error', message: 'Internal error' } }),
    true,
  );
  assert.equal(isTransientSseApiError({ type: 'error', error: { type: 'overloaded_error' } }), true);
  assert.equal(isTransientSseApiError({ type: 'error', error: { type: 'invalid_request_error' } }), false);

  // Probe helper distinguishes transient pre-output SSE api_error vs valid output stream.
  const encoder = new TextEncoder();
  const errBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
      ctrl.enqueue(
        encoder.encode('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"boom"}}\n\n'),
      );
      ctrl.close();
    },
  });
  const errProbe = await probePreOutputSseStream(errBody);
  assert.equal(errProbe.kind, 'transient_error');

  // End-to-end piProxy test: Step 1 calls tool, Step 2 hits HTTP 500 then pre-output SSE api_error, then succeeds on retry #2!
  let upstreamHits = 0;
  let toolExecutions = 0;
  const server = createServer((_req, res) => {
    upstreamHits += 1;
    if (upstreamHits === 1) {
      // Step 1 succeeds and requests tool call `c-1`.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'event: message_start\ndata: {"type":"message_start"}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"c-1","name":"write_note"}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      );
      return;
    }
    if (upstreamHits === 2) {
      // Step 2 attempt 1: transient HTTP 500 with Retry-After: 0
      res.writeHead(500, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end('{"error":{"type":"api_error","message":"internal server error"}}');
      return;
    }
    if (upstreamHits === 3) {
      // Step 2 attempt 2: 200 SSE pre-output overloaded_error
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'event: message_start\ndata: {"type":"message_start"}\n\n' +
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      );
      return;
    }
    // Step 2 attempt 3: succeeds!
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"All done"}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const proxy = await piProxy(
    {
      connection: {
        id: '11111111-1111-4111-8111-111111111111',
        version: 1,
        name: 'MiniMax',
        kind: 'pi',
        presetId: 'minimax-cn',
        baseUrl: `http://127.0.0.1:${addr.port}`,
        protocol: 'anthropic-messages',
        authMode: 'api-key',
        poolMode: 'pooled',
        acceptTasks: true,
        enabled: true,
        identityEpoch: 1,
        createdAt: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'MiniMax-M3.1-Flash',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'Update Notion' }],
      tools: [{ name: 'write_note', description: 'Write note', inputSchema: { type: 'object', properties: {} } }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => {
        toolExecutions += 1;
        return { ok: true, pageId: 'p-1' };
      },
      ask: async () => ({ decision: 'deny' }),
    },
    { transientRetryDelayMs: () => 5 },
  );
  t.after(() => proxy.close());

  // Step 1 model request
  const step1 = await fetch(`${proxy.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'MiniMax-M3.1-Flash',
      messages: [{ role: 'user', content: 'placeholder' }],
      tools: [{ name: 'write_note', input_schema: { type: 'object', properties: {} } }],
    }),
  });
  assert.equal(step1.status, 200);
  await step1.text();

  // Execute tool c-1 once
  const toolRes = await fetch(`${proxy.baseUrl}/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'c-1', name: 'write_note', input: { title: 'Note 1' } }),
  });
  assert.equal(toolRes.status, 200);
  assert.equal(toolExecutions, 1);

  // Step 2 continuation -> transparently retries 500 + pre-output SSE overloaded_error and succeeds!
  const step2 = await fetch(`${proxy.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'MiniMax-M3.1-Flash',
      messages: [
        { role: 'user', content: 'placeholder' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c-1', name: 'write_note', input: { title: 'Note 1' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c-1', content: '{"ok":true}' }] },
      ],
      tools: [{ name: 'write_note', input_schema: { type: 'object', properties: {} } }],
    }),
  });
  assert.equal(step2.status, 200);
  const step2Body = await step2.text();
  assert.ok(step2Body.includes('All done'));
  assert.equal(upstreamHits, 4);
  assert.equal(toolExecutions, 1, 'Step-1 tool must NEVER be re-executed during step-2 retries');
  assert.equal(proxy.transientRetryCount(), 2);
  assert.equal(proxy.stepRelaySnapshot()?.confirmedMutations.length, 1);
});

test('A3: Pi-to-Pi step_relay continues remaining work after confirmed writes + loop failure without duplicating writes, and fails closed on in-flight writes', async () => {
  const snapshot = buildStepRelaySnapshot([
    {
      stepSeq: 1,
      id: 'c-1',
      name: 'notion_create_pages',
      logicalName: 'notion_create_pages',
      arguments: { batch: 1, apiKey: 'sk-secret-1234567890abcdef' },
      resultSummary: '{"created":6}',
      isError: false,
      mutatingConfirmed: true,
    },
  ]);
  assert.ok(snapshot);
  const relayed = buildStepRelayMessages({
    baseMessages: [
      { role: 'system', content: 'You are a news bot.' },
      { role: 'user', content: 'Publish 10 articles to Notion.' },
    ],
    snapshot,
    reasonCode: 'MODEL_TOOL_LOOP_DETECTED',
    targetContextWindow: 128_000,
  });
  assert.equal(relayed.length, 2);
  assert.ok(relayed[1]!.content.includes('<completed_external_actions>'));
  assert.ok(relayed[1]!.content.includes('notion_create_pages'));
  assert.equal(relayed[1]!.content.includes('sk-secret-1234567890abcdef'), false);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-a3-'));
  const store = makeStoreWithRoute(dir, { autoFallback: true });
  try {
    const tools: ToolDefinition[] = [
      {
        name: 'notion_create_pages',
        description: 'Create Notion pages',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const decisions: string[] = [];
    const executedBatches: number[] = [];
    let backupReceivedRelayContext = false;

    const result = await dispatch(
      store,
      { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
      {
        pi: {
          tools: true,
          run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
            input.sent();
            input.accepted();
            if (input.modelId === 'MiniMax-M3.1-Flash') {
              await input.callTool('c-b1', 'notion_create_pages', { batch: 1 });
              const err = new RunError('MODEL_TOOL_LOOP_DETECTED', 'failed', false, { reason: 'contract loop' });
              attachStepRelaySnapshot(
                err,
                buildStepRelaySnapshot([
                  {
                    stepSeq: 1,
                    id: 'c-b1',
                    name: 'notion_create_pages',
                    logicalName: 'notion_create_pages',
                    arguments: { batch: 1 },
                    resultSummary: '{"created":6}',
                    isError: false,
                    mutatingConfirmed: true,
                  },
                ]),
              );
              throw err;
            }
            backupReceivedRelayContext = input.messages.some((m) => m.content.includes('<completed_external_actions>'));
            await input.callTool('c-b2', 'notion_create_pages', { batch: 2 });
            return { text: 'Finished batch 2 cleanly' };
          },
        },
      } as unknown as Parameters<typeof dispatch>[2],
      {
        run: makeScheduledRun('run-a3-relay'),
        prepared: {
          messages: [{ role: 'user', content: 'Publish batches 1 and 2' }],
          selection: { kind: 'modelRoute', routeId: 'route-md' },
          sessionMode: 'new_ephemeral',
          tools,
        },
        signal: new AbortController().signal,
        attempt: (info) => {
          decisions.push(String(info.decision));
          return `att-${decisions.length}`;
        },
        phase: () => {},
        delta: () => {},
        callTool: async (_att, _id, _name, input) => {
          executedBatches.push(Number(input.batch));
          return { ok: true, batch: input.batch };
        },
        ask: async () => ({ decision: 'deny' }),
      },
    );

    assert.equal(result.text, 'Finished batch 2 cleanly');
    assert.deepEqual(decisions, ['initial', 'step_relay']);
    assert.deepEqual(executedBatches, [1, 2]);
    assert.equal(backupReceivedRelayContext, true);

    // Fail-closed check: if a mutating tool is still in-flight (never returned), step_relay MUST NOT trigger!
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              input.sent();
              input.accepted();
              void input.callTool('c-inflight', 'notion_create_pages', { batch: 99 });
              await new Promise((r) => setTimeout(r, 10));
              const err = new RunError('MODEL_PROVIDER_FAILED', 'failed', false);
              attachStepRelaySnapshot(
                err,
                buildStepRelaySnapshot([
                  {
                    stepSeq: 1,
                    id: 'c-prev',
                    name: 'notion_create_pages',
                    logicalName: 'notion_create_pages',
                    arguments: { batch: 1 },
                    resultSummary: '{"created":1}',
                    isError: false,
                    mutatingConfirmed: true,
                  },
                ]),
              );
              throw err;
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-a3-inflight'),
          prepared: {
            messages: [{ role: 'user', content: 'Publish batch 99' }],
            selection: { kind: 'modelRoute', routeId: 'route-md' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => 'att-inflight',
          phase: () => {},
          delta: () => {},
          callTool: () => new Promise(() => {}),
          ask: async () => ({ decision: 'deny' }),
        },
      ),
      { code: 'EXECUTION_UNKNOWN' },
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B1: leaked tool markup sanitizer strips MiniMax leaks, recovers allowlisted interactive cards, never runs side-effect tools, and preserves code fences', () => {
  const realWorldLeak =
    '已完成 2 条视频写入。\n\n' +
    '<invoke name="render_interactive_card">]<]minimax[>[<title>补齐剩余 3 条视频 Notion 详情</title>\n' +
    '<description>请选择是否补齐剩余 3 条视频</description>\n' +
    '<fields>\n' +
    '<item><id>action</id><type>single_select</type><label>处理方式</label>' +
    '<options><item><value>retry</value><label>立即重试</label></item><item><value>skip</value><label>暂时跳过</label></item></options>' +
    '<required>true</required></item>\n' +
    '</fields>\n' +
    '<actions><item><id>confirm</id><label>确认</label><style>primary</style></item></actions>\n' +
    '</invoke>]<]minimax[>[</tool_call>';

  // Stream character-by-character in small uneven chunks to verify incremental buffer safety.
  const recovered: Data[] = [];
  const stripped: string[] = [];
  const filter = createLeakedToolMarkupStreamFilter({
    exposedToolNames: new Set(['render_interactive_card', 'shell_exec']),
    onRecoveredCard: (b) => recovered.push(b as unknown as Data),
    onStripped: (ev) => stripped.push(ev.toolName),
  });
  let streamed = '';
  for (let i = 0; i < realWorldLeak.length; i += 7) {
    streamed += filter.push(realWorldLeak.slice(i, i + 7));
  }
  streamed += filter.flush();
  assert.equal(streamed.trim(), '已完成 2 条视频写入。');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.kind, 'a2ui');
  assert.deepEqual(stripped, ['render_interactive_card']);

  // Secret-field card leak is stripped cleanly without recovering a card.
  const secretCardLeak =
    'Intro\n<invoke name="render_interactive_card">]<]minimax[>[<title>Login</title>' +
    '<fields><item><id>api_key</id><type>text</type><label>API Key</label></item></fields></invoke>';
  const secretRes = sanitizeLeakedToolMarkup(secretCardLeak, {
    exposedToolNames: new Set(['render_interactive_card']),
  });
  assert.equal(secretRes.text.trim(), 'Intro');
  assert.equal(secretRes.recoveredCards.length, 0);

  // Side-effecting tool leak is stripped and never recovered.
  const sideEffectLeak =
    'Report\n<invoke name="shell_exec">]<]minimax[>[<command>rm -rf /tmp/x</command></invoke>]<]minimax[>[</tool_call>';
  const sideRes = sanitizeLeakedToolMarkup(sideEffectLeak, {
    exposedToolNames: new Set(['shell_exec']),
  });
  assert.equal(sideRes.text.trim(), 'Report');
  assert.equal(sideRes.recoveredCards.length, 0);

  // Markdown fenced code blocks and inline code MUST remain untouched.
  const tutorial =
    'Example XML:\n```xml\n<invoke name="render_interactive_card">]<]minimax[>[<title>Demo</title></invoke>\n```\n' +
    'Inline `<invoke name="shell_exec">test</invoke>` stays intact.';
  const tutRes = sanitizeLeakedToolMarkup(tutorial, {
    exposedToolNames: new Set(['render_interactive_card', 'shell_exec']),
  });
  assert.equal(tutRes.text, tutorial);
  assert.equal(tutRes.events.length, 0);
});

test('B2: tool_call serialization-spill diagnostics emit targeted batch-size self-correction hint', () => {
  assert.throws(
    () =>
      parseToolArguments('tool_call', toolCallSchema, {
        name: 'mcp_notion_create_pages',
        arguments: { pages: [{ title: 'A' }] },
        item: { title: 'Spilled page' },
      }),
    (err: unknown) => {
      assert.ok(err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS');
      const hint = String(err.details?.hint ?? '');
      assert.ok(hint.includes('item'));
      assert.ok(hint.includes('reduce batch size'));
      return true;
    },
  );
});

test('C1: authenticated same-ecosystem MCP suppresses speculative web login walls while keeping explicit browser_handoff and unrelated web walls fail-closed', () => {
  assert.equal(isSameEcosystemDomain('app.notion.com', 'mcp.notion.com'), true);
  assert.equal(isSameEcosystemDomain('www.notion.so', 'mcp.notion.com'), true);
  assert.equal(isSameEcosystemDomain('x.com', 'mcp.notion.com'), false);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-c1-'));
  const store = openWorkspace(dir);
  try {
    // 1. Speculative/delegated app.notion.com login_wall + mcp.notion.com succeeded -> suppressed on succeeded run.
    recordRunSucceededMcpDomain(store, 'run-notion-ok', 'https://mcp.notion.com/mcp');
    recordRunBrowserAuthRequired(
      store,
      'run-notion-ok',
      {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://app.notion.com/login',
        domain: 'app.notion.com',
        source: 'login_wall',
        detectedAt: Date.now(),
      },
      { explicitHandoff: false },
    );
    const suppressed = resolveSettledGuardrailNotices(
      store,
      { id: 'run-notion-ok', status: 'succeeded', text: '已通过 Notion MCP 同步 2 条视频记录。' },
      false,
    );
    assert.equal(suppressed.browserAuthRequired, undefined);
    assert.equal(suppressed.hasGuardrailNotice, false);

    // 2. Explicit browser_handoff MUST NEVER be suppressed even if Notion MCP succeeded.
    recordRunSucceededMcpDomain(store, 'run-handoff', 'https://mcp.notion.com/mcp');
    recordRunBrowserAuthRequired(
      store,
      'run-handoff',
      {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://app.notion.com/login',
        domain: 'app.notion.com',
        source: 'browser_handoff',
        detectedAt: Date.now(),
      },
      { explicitHandoff: true },
    );
    const preservedHandoff = resolveSettledGuardrailNotices(
      store,
      { id: 'run-handoff', status: 'succeeded', text: 'Done' },
      false,
    );
    assert.equal(preservedHandoff.browserAuthRequired?.domain, 'app.notion.com');
    assert.equal(preservedHandoff.hasGuardrailNotice, true);

    // 3. Unrelated web login wall (x.com) MUST NEVER be suppressed by Notion MCP success.
    recordRunSucceededMcpDomain(store, 'run-x-wall', 'https://mcp.notion.com/mcp');
    recordRunBrowserAuthRequired(store, 'run-x-wall', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://x.com/i/flow/login',
      domain: 'x.com',
      source: 'login_wall',
      detectedAt: Date.now(),
    });
    const preservedX = resolveSettledGuardrailNotices(
      store,
      { id: 'run-x-wall', status: 'succeeded', text: 'Summary without X posts' },
      false,
    );
    assert.equal(preservedX.browserAuthRequired?.domain, 'x.com');
    assert.equal(preservedX.hasGuardrailNotice, true);

    // 4. CR PoC 6: explicit browser_handoff followed by passive login_wall keeps monotonic source='browser_handoff'.
    recordRunBrowserAuthRequired(
      store,
      'run-monotonic-handoff',
      {
        profileKey: 'default',
        profileName: 'Default',
        url: 'https://app.notion.com/login',
        domain: 'app.notion.com',
        source: 'browser_handoff',
        detectedAt: Date.now(),
      },
      { explicitHandoff: true },
    );
    recordRunBrowserAuthRequired(store, 'run-monotonic-handoff', {
      profileKey: 'default',
      profileName: 'Default',
      url: 'https://app.notion.com/login',
      domain: 'app.notion.com',
      source: 'login_wall',
      detectedAt: Date.now() + 10,
    });
    recordRunSucceededMcpDomain(store, 'run-monotonic-handoff', 'https://mcp.notion.com/mcp');
    const monotonic = resolveSettledGuardrailNotices(
      store,
      { id: 'run-monotonic-handoff', status: 'succeeded', text: 'Done' },
      false,
    );
    assert.equal(monotonic.browserAuthRequired?.source, 'browser_handoff');
    assert.equal(monotonic.hasGuardrailNotice, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: real AttemptGuards loop relay, archived interim narration, fail-closed backup failure on 3-candidate route, B1 permission gate & double-backtick code, and S-5 EOF SSE frame', async () => {
  // 1. S-5: EOF SSE api_error frame without trailing blank line is detected as transient_error.
  const encoder = new TextEncoder();
  const eofErrBody = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode('data: {"type":"error","error":{"type":"api_error","message":"eof boom"}}'));
      ctrl.close();
    },
  });
  const eofProbe = await probePreOutputSseStream(eofErrBody);
  assert.equal(eofProbe.kind, 'transient_error');

  // 2. B1 PoC 4 & M-1: unexposed render_interactive_card strips leak without emitting card; double-backtick inline code stays untouched.
  const cardLeak =
    'Done.\n<invoke name="render_interactive_card">]<]minimax[>[<title>Pick</title>' +
    '<actions><item><id>ok</id><label>OK</label><style>primary</style></item></actions></invoke>]<]minimax[>[</tool_call>';
  const unexposed = sanitizeLeakedToolMarkup(cardLeak, {
    exposedToolNames: new Set(['read_file']),
  });
  assert.equal(unexposed.text.trim(), 'Done.');
  assert.equal(unexposed.recoveredCards.length, 0);

  const doubleTick = 'Use ``<invoke name="shell_exec">demo</invoke>`` in docs.';
  const doubleTickRes = sanitizeLeakedToolMarkup(doubleTick, {
    exposedToolNames: new Set(['shell_exec']),
  });
  assert.equal(doubleTickRes.text, doubleTick);
  assert.equal(doubleTickRes.events.length, 0);

  // 3. A3 PoC 1 + PoC 2: real AttemptGuards 3x INVALID_TOOL_ARGUMENTS + archived pre-tool interim narration relays cleanly via rawError snapshot!
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-a3-'));
  const store = makeStoreWithRoute(dir, { autoFallback: true });
  try {
    const tools: ToolDefinition[] = [
      {
        name: 'notion_create_pages',
        description: 'Create Notion pages',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const decisions: string[] = [];
    const modelsTried: string[] = [];
    const relayRes = await dispatch(
      store,
      { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
      {
        pi: {
          tools: true,
          run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
            modelsTried.push(input.modelId);
            input.sent();
            input.accepted();
            if (input.modelId === 'MiniMax-M3.1-Flash') {
              // PoC 2: emit pre-tool narration and archive it before tool execution.
              input.onEvent?.({ kind: 'assistant_turn_start' });
              input.delta('正在写入第一批 Notion 页面…');
              input.archiveInterimText?.();
              await input.callTool('c-ok', 'notion_create_pages', { batch: 1 });
              // PoC 1: trigger REAL AttemptGuards contract loop (3x INVALID_TOOL_ARGUMENTS) which aborts input.signal.
              for (let i = 0; i < 3; i += 1) {
                input.onEvent?.({ kind: 'assistant_turn_start' });
                await input.callTool(`c-bad-${i}`, 'notion_create_pages', { bad: true }).catch(() => {});
              }
              if (!input.signal.aborted) {
                throw new Error('Expected AttemptGuards to abort signal on 3x contract loop');
              }
              const cancelErr = new RunError('EXECUTION_CANCELLED', 'cancelled');
              attachStepRelaySnapshot(
                cancelErr,
                buildStepRelaySnapshot([
                  {
                    stepSeq: 1,
                    id: 'c-ok',
                    name: 'notion_create_pages',
                    logicalName: 'notion_create_pages',
                    arguments: { batch: 1 },
                    resultSummary: '{"created":6}',
                    isError: false,
                    mutatingConfirmed: true,
                  },
                ]),
              );
              throw cancelErr;
            }
            return { text: 'DeepSeek finished remaining batch after real AttemptGuards abort' };
          },
        },
      } as unknown as Parameters<typeof dispatch>[2],
      {
        run: makeScheduledRun('run-cr-poc1-poc2'),
        prepared: {
          messages: [{ role: 'user', content: 'Publish batches' }],
          selection: { kind: 'modelRoute', routeId: 'route-md' },
          sessionMode: 'new_ephemeral',
          tools,
        },
        signal: new AbortController().signal,
        attempt: (info) => {
          decisions.push(String(info.decision));
          return `att-${decisions.length}`;
        },
        phase: () => {},
        delta: () => {},
        archiveInterimText: () => {},
        callTool: async (_att, _id, _name, input) => {
          if (input.bad) {
            throw new HostError('INVALID_TOOL_ARGUMENTS', { field: 'arguments', reason: 'Unrecognized key: item' });
          }
          return { ok: true };
        },
        ask: async () => ({ decision: 'deny' }),
      },
    );
    assert.equal(relayRes.text, 'DeepSeek finished remaining batch after real AttemptGuards abort');
    assert.deepEqual(modelsTried, ['MiniMax-M3.1-Flash', 'deepseek-flash']);
    assert.deepEqual(decisions, ['initial', 'step_relay']);

    // 4. A3 PoC 3a: 3-candidate route where Attempt 2 (step_relay) fails pre-execution 429 -> MUST fail closed with EXECUTION_UNKNOWN and NEVER launch Attempt 3 from scratch!
    store.put<Connection>(TABLE.connection, {
      id: 'conn-oai',
      version: 1,
      name: 'OpenAI',
      kind: 'pi',
      presetId: 'openai-api',
      baseUrl: 'https://api.openai.com/v1',
      protocol: 'openai-responses',
      authMode: 'api-key',
      poolMode: 'pooled',
      acceptTasks: true,
      enabled: true,
      identityEpoch: 1,
      createdAt: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put<Model>(TABLE.model, {
      id: 'conn-oai:gpt-5',
      connectionId: 'conn-oai',
      identityEpoch: 1,
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      name: 'gpt-5',
      source: 'manual',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    });
    store.put<Route>(TABLE.route, {
      id: 'route-3',
      version: 1,
      name: 'M+D+O',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: 'conn-mm', modelId: 'MiniMax-M3.1-Flash', enabled: true },
        { connectionId: 'conn-ds', modelId: 'deepseek-flash', enabled: true },
        { connectionId: 'conn-oai', modelId: 'gpt-5', enabled: true },
      ],
    });
    const tried3: string[] = [];
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              tried3.push(input.modelId);
              input.sent();
              if (input.modelId === 'MiniMax-M3.1-Flash') {
                input.accepted();
                await input.callTool('c-1', 'notion_create_pages', { batch: 1 });
                const err = new RunError('MODEL_PROVIDER_FAILED', 'failed', false);
                attachStepRelaySnapshot(
                  err,
                  buildStepRelaySnapshot([
                    {
                      stepSeq: 1,
                      id: 'c-1',
                      name: 'notion_create_pages',
                      logicalName: 'notion_create_pages',
                      arguments: { batch: 1 },
                      resultSummary: '{"created":6}',
                      isError: false,
                      mutatingConfirmed: true,
                    },
                  ]),
                );
                throw err;
              }
              // Attempt 2 (DeepSeek) fails pre-execution with 429!
              throw new RunError('MODEL_RATE_LIMITED', 'unexecuted', true);
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-cr-poc3'),
          prepared: {
            messages: [{ role: 'user', content: 'Publish batches' }],
            selection: { kind: 'modelRoute', routeId: 'route-3' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => `att3-${tried3.length}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'deny' }),
        },
      ),
      { code: 'EXECUTION_UNKNOWN' },
    );
    assert.deepEqual(
      tried3,
      ['MiniMax-M3.1-Flash', 'deepseek-flash'],
      'Must NEVER fall through to candidate 3 from scratch',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
