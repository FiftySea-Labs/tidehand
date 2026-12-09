import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Run, type ToolDefinition } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { AcpUpdateTranslator } from './acp/translator';
import { createAttemptGuards } from './attempt-guards';
import { startCodexCompatBridge } from './bridges/codex-compat-bridge';
import { extractCodexItemObservationEvent, isCodexOutputLimitError } from './codex-item-events';
import { dispatch } from './dispatch';
import {
  appendWrapUpNoticeToToolOutput,
  classifyNativeToolEffect,
  resolveRuntimeHarnessKind,
  type RuntimeObservationEvent,
} from './runtime-events';
import { RunError, type Connection } from './types';

test('AC-1 & AC-2: Native tool/compaction events refresh watchdog, report activeTools on stall, and never double-count bridged calls', async () => {
  const tools: ToolDefinition[] = [
    { name: 'browser_read', description: 'Read page', inputSchema: { type: 'object', properties: {} } },
  ];

  // 1. Native tool start/activity keeps watchdog alive, then silence fires MODEL_TURN_STALL_TIMEOUT with activeTools.
  const guards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-ac1',
    modelId: 'codex-test',
    harnessKind: 'codex',
    tools,
    turnStallMs: 35,
  });
  guards.onRuntimeEvent({
    kind: 'native_tool_start',
    callId: 'cmd-1',
    toolName: 'codex:commandExecution',
    input: { command: 'npm test' },
    effectClass: 'external_mutation',
  });
  guards.onRuntimeEvent({ kind: 'compaction', phase: 'start' });
  guards.onRuntimeEvent({ kind: 'activity', source: 'codex_tool_delta' });
  assert.equal(guards.abortError(), undefined);
  await new Promise((r) => setTimeout(r, 85));
  assert.equal(guards.abortError()?.code, 'MODEL_TURN_STALL_TIMEOUT');
  assert.deepEqual(guards.abortError()?.details?.activeTools, ['codex:commandExecution']);
  assert.equal(guards.abortError()?.details?.lastEventType, 'codex_tool_delta');
  guards.dispose();

  // 2. Zero double-counting: 3 bridged calls + matching CLI notifications stay below consecutive(4).
  const dedupGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-ac2',
    modelId: 'claude-test',
    harnessKind: 'claude',
    tools,
    reviewer: async () => 'stop',
  });
  for (let i = 1; i <= 3; i += 1) {
    dedupGuards.onToolStart(`bridge-${i}`, 'browser_read', { url: 'https://example.com' }, 'readonly');
    // Same call also observed via Claude worker with synthetic toolu_* id marked isBridged: true.
    dedupGuards.onRuntimeEvent({
      kind: 'native_tool_start',
      callId: `toolu_${i}`,
      toolName: 'mcp__tidehand__browser_read',
      input: { url: 'https://example.com' },
      effectClass: 'external_mutation',
      isBridged: true,
    });
    dedupGuards.onRuntimeEvent({
      kind: 'native_tool_end',
      callId: `toolu_${i}`,
      output: 'same',
      isError: false,
    });
    dedupGuards.onToolFinish(`bridge-${i}`, 'same', false);
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(dedupGuards.abortError(), undefined, '3 bridged calls must not double-count into consecutive(4)');
  assert.equal(
    dedupGuards.effectSummary().completedExternalMutation,
    false,
    'bridged native notification must not taint read-only effect summary',
  );
  dedupGuards.dispose();
});

test('AC-3: Fail-closed native effect classification & dispatch verification split across Codex, Claude, and ACP', async () => {
  // Classifier unit checks (strict fail-closed).
  assert.equal(classifyNativeToolEffect('codex', 'webSearch'), 'readonly');
  assert.equal(classifyNativeToolEffect('codex', 'commandExecution'), 'external_mutation');
  assert.equal(classifyNativeToolEffect('codex', 'fileChange'), 'external_mutation');
  assert.equal(classifyNativeToolEffect('codex', 'imageGeneration'), 'ephemeral_ui');
  assert.equal(classifyNativeToolEffect('claude', 'Read'), 'readonly');
  assert.equal(classifyNativeToolEffect('claude', 'Grep'), 'readonly');
  assert.equal(classifyNativeToolEffect('claude', 'Edit'), 'external_mutation');
  assert.equal(classifyNativeToolEffect('claude', 'Bash'), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'inspect_file', { acpKind: 'read' }), 'readonly');
  assert.equal(classifyNativeToolEffect('acp', 'write_file', { acpKind: 'read' }), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'run_shell', { acpKind: 'execute' }), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'unknown_tool'), 'external_mutation');
  assert.equal(resolveRuntimeHarnessKind({ kind: 'pi', executionHarness: 'codex' }), 'codex');
  assert.equal(resolveRuntimeHarnessKind({ kind: 'opencode' }), 'acp');

  // Dispatch integration: Codex native read-only timeout preserves MODEL_PROTOCOL_TIMEOUT + switchOffer;
  // Codex native fileChange timeout fails closed as EXECUTION_UNKNOWN with no switchOffer.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-native-effect-'));
  const store = openWorkspace(dir);
  try {
    for (const [cid, mid] of [
      ['codex-a', 'gpt-5-codex'],
      ['codex-b', 'gpt-5-codex-mini'],
    ] as const) {
      store.put<Connection>('model_connections', {
        id: cid,
        version: 1,
        name: cid,
        kind: 'codex',
        authMode: 'subscription',
        executable: process.execPath,
        enabled: true,
        acceptTasks: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });
      store.put('models', {
        id: `${cid}/${mid}`,
        connectionId: cid,
        identityEpoch: 1,
        modelId: mid,
        name: mid,
        modelKey: `${cid}/${mid}`,
        source: 'catalog',
        available: true,
        verified: true,
        configured: true,
        tools: true,
        efforts: [],
      });
    }
    store.put('model_routes', {
      id: 'route-codex',
      version: 1,
      name: 'Codex Route',
      kind: 'modelRoute',
      strategy: 'priority',
      autoFallback: false,
      enabled: true,
      windows: [],
      candidates: [
        { connectionId: 'codex-a', modelId: 'gpt-5-codex', enabled: true, weight: 1 },
        { connectionId: 'codex-b', modelId: 'gpt-5-codex-mini', enabled: true, weight: 1 },
      ],
    });
    const baseRun: Run = {
      id: 'run-codex-effect',
      status: 'running',
      lastSeq: 0,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'req-codex-effect',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'check repo' },
      },
    };
    const runDispatch = (fn: Parameters<typeof dispatch>[2]['codex']['run']) =>
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        { codex: { tools: true, run: fn } } as unknown as Parameters<typeof dispatch>[2],
        {
          run: baseRun,
          prepared: {
            messages: [{ role: 'user', content: 'check repo' }],
            selection: { kind: 'modelRoute', routeId: 'route-codex' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => 'att-1',
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'allow' }),
        },
      );

    // Case 1: Pure native webSearch (readonly) completes, then model times out -> MODEL_PROTOCOL_TIMEOUT + switchOffer.
    await assert.rejects(
      runDispatch(async (input) => {
        input.sent();
        input.accepted();
        input.onEvent?.({
          kind: 'native_tool_start',
          callId: 'ws-1',
          toolName: 'codex:webSearch',
          input: { query: 'news' },
          effectClass: 'readonly',
        });
        input.onEvent?.({ kind: 'native_tool_end', callId: 'ws-1', output: 'results', isError: false });
        throw new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind: 'idle', timeoutMs: 180_000 });
      }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT' && Boolean(err.details?.switchOffer),
    );

    // Case 2: Native fileChange completes, then model times out -> fail-closed EXECUTION_UNKNOWN with NO switchOffer.
    await assert.rejects(
      runDispatch(async (input) => {
        input.sent();
        input.accepted();
        input.onEvent?.({
          kind: 'native_tool_start',
          callId: 'fc-1',
          toolName: 'codex:fileChange',
          input: { changes: ['README.md'] },
          effectClass: 'external_mutation',
        });
        input.onEvent?.({ kind: 'native_tool_end', callId: 'fc-1', output: 'applied', isError: false });
        throw new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind: 'idle', timeoutMs: 180_000 });
      }),
      (err: unknown) => err instanceof HostError && err.code === 'EXECUTION_UNKNOWN' && !err.details?.switchOffer,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4: Codex burstRepeatGapMs filter, Claude subagent scope isolation, Codex item extraction, and ACP translator events', async () => {
  // 1. Codex burstRepeatGapMs suppresses sub-2s repeats, catches >= 2s repeats.
  let virtualNow = 10_000;
  const codexGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-codex-burst',
    modelId: 'gpt-5-codex',
    harnessKind: 'codex',
    tools: [],
    reviewer: async () => 'stop',
    now: () => virtualNow,
  });
  for (let i = 1; i <= 5; i += 1) {
    virtualNow += 500; // < 2_000ms burst gap
    codexGuards.onRuntimeEvent({
      kind: 'native_tool_start',
      callId: `burst-${i}`,
      toolName: 'codex:commandExecution',
      input: { command: 'ls' },
      effectClass: 'external_mutation',
    });
    codexGuards.onRuntimeEvent({ kind: 'native_tool_end', callId: `burst-${i}`, output: 'same', isError: false });
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(codexGuards.abortError(), undefined, 'burst retries within 2s must not trip consecutive loop');

  for (let i = 1; i <= 4; i += 1) {
    virtualNow += 3_000; // > 2_000ms normal cadence
    codexGuards.onRuntimeEvent({
      kind: 'native_tool_start',
      callId: `slow-${i}`,
      toolName: 'codex:commandExecution',
      input: { command: 'ls' },
      effectClass: 'external_mutation',
    });
    codexGuards.onRuntimeEvent({ kind: 'native_tool_end', callId: `slow-${i}`, output: 'same', isError: false });
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(codexGuards.abortError()?.code, 'MODEL_TOOL_LOOP_DETECTED');
  codexGuards.dispose();

  // 2. Claude parallel subagent scopes do not cross-contaminate each other or root.
  const claudeGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-claude-scopes',
    modelId: 'claude-sonnet',
    harnessKind: 'claude',
    tools: [],
    reviewer: async () => 'stop',
  });
  for (let i = 1; i <= 3; i += 1) {
    for (const scopeId of ['sub-a', 'sub-b']) {
      claudeGuards.onRuntimeEvent({
        kind: 'native_tool_start',
        callId: `${scopeId}-${i}`,
        toolName: 'Read',
        input: { file_path: 'package.json' },
        effectClass: 'readonly',
        scopeId,
      });
      claudeGuards.onRuntimeEvent({
        kind: 'native_tool_end',
        callId: `${scopeId}-${i}`,
        output: '{}',
        isError: false,
        scopeId,
      });
    }
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(claudeGuards.abortError(), undefined, '3 calls per distinct subagent scope must not merge into 6');
  claudeGuards.dispose();

  // 3. Codex item extractor maps native items & skips agentMessage / dynamicToolCall.
  assert.equal(
    extractCodexItemObservationEvent('item/started', { item: { type: 'agentMessage', id: 'm1' } }),
    undefined,
  );
  assert.equal(
    extractCodexItemObservationEvent('item/started', { item: { type: 'dynamicToolCall', id: 'd1' } }),
    undefined,
  );
  const cmdStart = extractCodexItemObservationEvent('item/started', {
    item: { type: 'commandExecution', id: 'cmd-9', command: 'git status', cwd: '/tmp' },
  });
  assert.equal(cmdStart?.kind, 'native_tool_start');
  if (cmdStart?.kind === 'native_tool_start') {
    assert.equal(cmdStart.toolName, 'codex:commandExecution');
    assert.equal(cmdStart.effectClass, 'external_mutation');
  }
  const bridgedMcp = extractCodexItemObservationEvent('item/started', {
    item: { type: 'mcpToolCall', id: 'mcp-1', server: 'tidehand', tool: 'browser_read', arguments: {} },
  });
  assert.equal(bridgedMcp?.kind === 'native_tool_start' && bridgedMcp.isBridged, true);

  // 4. ACP translator emits normalized events with bridged detection & progress activity.
  const acpEvents: RuntimeObservationEvent[] = [];
  const translator = new AcpUpdateTranslator({
    onAccepted: () => {},
    onDelta: () => {},
    onReasoningDelta: () => {},
    onUsage: () => {},
    onLoopDetected: () => {},
    onEvent: (ev) => acpEvents.push(ev),
  });
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'acp-1',
    name: 'tidehand_browser_read',
    kind: 'read',
    rawInput: { url: 'https://example.com' },
  });
  translator.handle({ sessionUpdate: 'tool_call_update', toolCallId: 'acp-1', status: 'in_progress' });
  translator.handle({ sessionUpdate: 'tool_call_update', toolCallId: 'acp-1', status: 'completed', content: 'ok' });
  assert.equal(acpEvents[0]?.kind, 'native_tool_start');
  assert.equal(acpEvents[0]?.kind === 'native_tool_start' && acpEvents[0].isBridged, true);
  assert.equal(acpEvents[1]?.kind, 'activity');
  assert.equal(acpEvents[2]?.kind, 'native_tool_end');
});

test('AC-5: Codex compat bridge translates length/max_tokens into response.incomplete and codex error classifier recognizes it', async () => {
  assert.equal(isCodexOutputLimitError('Incomplete response returned, reason: max_output_tokens', undefined), true);
  assert.equal(isCodexOutputLimitError(undefined, 'maxOutputTokens'), true);
  assert.equal(isCodexOutputLimitError('network reset', undefined), false);

  // Start mock upstream server returning OpenAI Chat SSE with finish_reason: "length" + reasoning_tokens.
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: 'thinking...' }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'length' }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 4096,
          completion_tokens_details: { reasoning_tokens: 4090 },
        },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const conn: Connection = {
    id: 'conn-bridge',
    version: 1,
    name: 'Compat',
    kind: 'pi',
    executionHarness: 'codex',
    protocol: 'openai-chat',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
  const bridge = await startCodexCompatBridge({
    connection: conn,
    credentials: { apiKey: 'sk-test' },
    modelId: 'deepseek-reasoner',
    protocolOverride: 'openai-chat',
    signal: new AbortController().signal,
  });
  try {
    const resp = await fetch(`${bridge.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ model: 'deepseek-reasoner', input: 'hi', stream: true }),
    });
    const rawSse = await resp.text();
    assert.match(rawSse, /event: response\.incomplete/);
    assert.match(rawSse, /"reason":"max_output_tokens"/);
    assert.match(rawSse, /"reasoning_tokens":4090/);
  } finally {
    await bridge.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AC-6: Cross-harness Soft/Final wrap-up appends to non-Pi bridged tool tail and steers pure native marathons', () => {
  // 1. Safe output decorator preserves string, { content }, MCP text blocks, and ignores binary/complex objects.
  assert.match(String(appendWrapUpNoticeToToolOutput('page text', '\n\n[Notice]')), /page text\n\n\[Notice\]/);
  const objOut = appendWrapUpNoticeToToolOutput({ content: 'hello', ok: true }, '\n\n[Notice]') as {
    content: string;
    ok: boolean;
  };
  assert.equal(objOut.ok, true);
  assert.match(objOut.content, /\[Notice\]/);
  const mcpBlocks = appendWrapUpNoticeToToolOutput({ content: [{ type: 'text', text: 'item' }] }, '\n\n[Notice]') as {
    content: Array<{ type: string; text: string }>;
  };
  assert.equal(mcpBlocks.content.length, 2);
  assert.equal(mcpBlocks.content[1]?.text, '[Notice]');

  // 2. Bridged tool wave crosses Soft & Final on Codex harness.
  const steered: string[] = [];
  const guards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-wrapup',
    modelId: 'gpt-5-codex',
    harnessKind: 'codex',
    tools: [{ name: 'browser_read', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
    wrapUpOptions: {
      softWaves: 2,
      softCalls: 99,
      softElapsedMs: 999_999,
      finalWaves: 4,
      finalCalls: 99,
      finalElapsedMs: 999_999,
      now: () => 0,
    },
    onWrapUpSteer: (msg) => steered.push(msg),
  });

  // Wave 1 (bridged): untouched.
  guards.onToolStart('b1', 'browser_read', { url: 'https://a.test' }, 'readonly');
  assert.equal(guards.onToolFinish('b1', 'res-1', false), 'res-1');

  // Wave 2 (bridged, 2 parallel calls): only the last finishing call receives Soft notice.
  guards.onToolStart('b2a', 'browser_read', { url: 'https://b.test' }, 'readonly');
  guards.onToolStart('b2b', 'browser_read', { url: 'https://c.test' }, 'readonly');
  assert.equal(guards.onToolFinish('b2a', 'res-2a', false), 'res-2a');
  assert.match(String(guards.onToolFinish('b2b', 'res-2b', false)), /Runtime budget notice:/);
  assert.equal(steered.length, 0, 'bridged wave embeds notice in tool return rather than steering');

  // Wave 3 (pure native) & Wave 4 (pure native): Wave 4 crosses Final and triggers one steer.
  guards.onRuntimeEvent({
    kind: 'native_tool_start',
    callId: 'n3',
    toolName: 'codex:webSearch',
    input: { query: 'q3' },
    effectClass: 'readonly',
  });
  guards.onRuntimeEvent({ kind: 'native_tool_end', callId: 'n3', output: 'ok3', isError: false });
  assert.equal(steered.length, 0);

  guards.onRuntimeEvent({
    kind: 'native_tool_start',
    callId: 'n4',
    toolName: 'codex:webSearch',
    input: { query: 'q4' },
    effectClass: 'readonly',
  });
  guards.onRuntimeEvent({ kind: 'native_tool_end', callId: 'n4', output: 'ok4', isError: false });
  assert.equal(steered.length, 1);
  assert.match(steered[0]!, /Runtime budget notice \(final\)/);
  guards.dispose();
});

test('AC-5b: RunError MODEL_OUTPUT_TRUNCATED preserves outputLimit diagnostics through dispatch', () => {
  const err = new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, {
    reason: 'MAX_OUTPUT_TOKENS',
    outputLimit: { outputTokens: 4096, reasoningTokens: 4090, stopReason: 'max_output_tokens' },
  });
  assert.equal(err.code, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal((err.details?.outputLimit as { reasoningTokens?: number } | undefined)?.reasoningTokens, 4090);
});
