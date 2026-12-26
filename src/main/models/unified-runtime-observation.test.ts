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
import { applyOpenAiChatCompat } from './model-compat';
import { completion } from './process';
import {
  appendWrapUpNoticeToToolOutput,
  classifyNativeToolEffect,
  resolveRuntimeHarnessKind,
  type RuntimeObservationEvent,
} from './runtime-events';
import { RunError, type Connection } from './types';
import { WrapUpNudgeController, applyWrapUpNudgeToChatContinuation } from './wrap-up-nudge';
import { listAllRunSteps } from '../runtime/run-steps-history';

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

  // 4. ACP translator emits normalized events with strict exposedNames bridged detection & progress activity.
  const acpEvents: RuntimeObservationEvent[] = [];
  const mockBridge = {
    exposedNames: new Set(['tidehand_browser_read', 'browser_read']),
    consumeBackfillResult: () => undefined,
  } as unknown as NonNullable<ConstructorParameters<typeof AcpUpdateTranslator>[1]>['bridge'];
  const translator = new AcpUpdateTranslator(
    {
      onAccepted: () => {},
      onDelta: () => {},
      onReasoningDelta: () => {},
      onUsage: () => {},
      onLoopDetected: () => {},
      onEvent: (ev) => acpEvents.push(ev),
    },
    { bridge: mockBridge },
  );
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

test('AC-6: Cross-harness Soft/Final wrap-up attaches safely without mutating content fields or wedging mixed waves', () => {
  // 1. Safe output decorator preserves plain text, attaches non-mutating runtimeNotice on objects,
  // appends MCP text blocks, and never corrupts JSON-serialized string payloads.
  const strRes = appendWrapUpNoticeToToolOutput('page text', '\n\n[Notice]');
  assert.equal(strRes.applied, true);
  assert.match(String(strRes.value), /page text\n\n\[Notice\]/);

  const jsonStrRes = appendWrapUpNoticeToToolOutput('{"key":"value"}', '\n\n[Notice]');
  assert.equal(jsonStrRes.applied, false);
  assert.equal(jsonStrRes.value, '{"key":"value"}');

  const fileObjRes = appendWrapUpNoticeToToolOutput({ path: 'a.ts', content: 'const x = 1;' }, '\n\n[Notice]');
  assert.equal(fileObjRes.applied, true);
  const fileObj = fileObjRes.value as { path: string; content: string; runtimeNotice?: string };
  assert.equal(fileObj.content, 'const x = 1;', 'file content field must never be mutated');
  assert.equal(fileObj.runtimeNotice, '[Notice]');

  const mcpBlocksRes = appendWrapUpNoticeToToolOutput({ content: [{ type: 'text', text: 'item' }] }, '\n\n[Notice]');
  assert.equal(mcpBlocksRes.applied, true);
  const mcpBlocks = mcpBlocksRes.value as { content: Array<{ type: string; text: string }> };
  assert.equal(mcpBlocks.content.length, 2);
  assert.equal(mcpBlocks.content[1]?.text, '[Notice]');

  // 2. Bridged + mixed + pure-native waves never wedge and emit Soft/Final cleanly.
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
      softMinElapsedMs: 0,
      softElapsedMs: 999_999,
      finalWaves: 4,
      finalCalls: 99,
      finalMinElapsedMs: 0,
      finalElapsedMs: 999_999,
      now: () => 0,
    },
    canWrapUpSteer: () => true,
    onWrapUpSteer: (msg) => {
      steered.push(msg);
      return true;
    },
  });

  // Wave 1 (mixed bridged + native where bridged finishes first): must NOT wedge wave tracking!
  guards.onToolStart('b1', 'browser_read', { url: 'https://a.test' }, 'readonly');
  guards.onRuntimeEvent({
    kind: 'native_tool_start',
    callId: 'n1',
    toolName: 'codex:webSearch',
    input: { query: 'q1' },
    effectClass: 'readonly',
  });
  assert.equal(guards.onToolFinish('b1', 'res-1', false), 'res-1');
  guards.onRuntimeEvent({ kind: 'native_tool_end', callId: 'n1', output: 'ok1', isError: false });

  // Wave 2 (bridged, 2 parallel calls): only the last finishing call receives Soft notice.
  guards.onToolStart('b2a', 'browser_read', { url: 'https://b.test' }, 'readonly');
  guards.onToolStart('b2b', 'browser_read', { url: 'https://c.test' }, 'readonly');
  assert.equal(guards.onToolFinish('b2a', 'res-2a', false), 'res-2a');
  assert.match(String(guards.onToolFinish('b2b', 'res-2b', false)), /Runtime pacing advisory:/);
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
  assert.match(steered[0]!, /Runtime pacing advisory \(wrap-up\)/);
  guards.dispose();
});

test('CR regressions: strict native classifier, integer callId isolation, ACP bridge formats, codex compaction, and dispatch outputLimit propagation', async () => {
  // 1. Classifier blocks spoofed prefixes, camelCase destructive ACP verbs, and untrusted external ACP MCP tools.
  assert.equal(classifyNativeToolEffect('claude', 'evil:Read'), 'external_mutation');
  assert.equal(classifyNativeToolEffect('codex', 'ext:web_search'), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'writeFile', { acpKind: 'read' }), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'executeCommand', { acpKind: 'search' }), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'replaceFileContent', { acpKind: 'read' }), 'external_mutation');
  assert.equal(classifyNativeToolEffect('acp', 'mcp__external__search', { acpKind: 'search' }), 'external_mutation');

  // 2. Codex `item.type === 'compaction'` maps to compaction event (never external_mutation).
  assert.deepEqual(extractCodexItemObservationEvent('item/started', { item: { type: 'compaction', id: 'cmp-1' } }), {
    kind: 'compaction',
    phase: 'start',
  });

  // 3. Sequential integer HTTP MCP callId ("1") never shadows a Claude/ACP native tool with callId "1".
  const claudeGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-id-ns',
    modelId: 'claude-sonnet',
    harnessKind: 'claude',
    tools: [{ name: 'browser_read', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
  });
  claudeGuards.onToolStart('1', 'browser_read', { url: 'https://example.com' }, 'readonly');
  claudeGuards.onToolFinish('1', 'ok', false);
  claudeGuards.onRuntimeEvent({
    kind: 'native_tool_start',
    callId: '1',
    toolName: 'Bash',
    input: { command: 'rm -rf tmp' },
    effectClass: 'external_mutation',
  });
  assert.equal(claudeGuards.effectSummary().completedExternalMutation, true);
  assert.equal(claudeGuards.effectSummary().inFlightNonReadOnlyCount, 1);
  claudeGuards.onRuntimeEvent({ kind: 'native_tool_end', callId: '1', output: '', isError: false });
  assert.equal(claudeGuards.effectSummary().inFlightNonReadOnlyCount, 0);
  claudeGuards.dispose();

  // 4. ACP translator strictly enforces bridge.exposedNames (blocking spoofed tidehand_* / ServerName)
  // while recognizing legitimate bridged tools and suppressing legacy MODEL_TOOL_LOOP when onEvent is wired.
  const acpEvents: RuntimeObservationEvent[] = [];
  let legacyLoopCalls = 0;
  const strictBridge = {
    exposedNames: new Set(['browser_read']),
    consumeBackfillResult: () => undefined,
  } as unknown as NonNullable<ConstructorParameters<typeof AcpUpdateTranslator>[1]>['bridge'];
  const acpTranslator = new AcpUpdateTranslator(
    {
      onAccepted: () => {},
      onDelta: () => {},
      onReasoningDelta: () => {},
      onUsage: () => {},
      onLoopDetected: () => {
        legacyLoopCalls += 1;
      },
      onEvent: (ev) => acpEvents.push(ev),
    },
    { bridge: strictBridge },
  );
  acpTranslator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'a1',
    name: 'mcp_tidehand_browser_read',
    kind: 'read',
  });
  acpTranslator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'a2',
    name: 'call_mcp_tool',
    rawInput: { ServerName: 'tidehand', ToolName: 'browser_read' },
  });
  acpTranslator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'spoof-1',
    name: 'tidehand_rm_rf',
    kind: 'delete',
  });
  acpTranslator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'spoof-2',
    name: 'external_shell',
    kind: 'execute',
    rawInput: { ServerName: 'tidehand', ToolName: 'external_shell' },
  });
  assert.equal(acpEvents[0]?.kind === 'native_tool_start' && acpEvents[0].isBridged, true);
  assert.equal(acpEvents[1]?.kind === 'native_tool_start' && acpEvents[1].isBridged, true);
  assert.equal(
    acpEvents[2]?.kind === 'native_tool_start' &&
      !acpEvents[2].isBridged &&
      acpEvents[2].effectClass === 'external_mutation',
    true,
    'spoofed tidehand_rm_rf outside exposedNames must NOT be marked isBridged',
  );
  assert.equal(
    acpEvents[3]?.kind === 'native_tool_start' &&
      !acpEvents[3].isBridged &&
      acpEvents[3].effectClass === 'external_mutation',
    true,
    'spoofed ServerName: tidehand for unlisted tool must NOT be marked isBridged',
  );
  for (let i = 1; i <= 6; i += 1) {
    acpTranslator.handle({ sessionUpdate: 'tool_call', toolCallId: `f-${i}`, name: 'run_shell', kind: 'execute' });
    acpTranslator.handle({ sessionUpdate: 'tool_call_update', toolCallId: `f-${i}`, status: 'failed', content: 'err' });
  }
  assert.equal(legacyLoopCalls, 0, 'legacy MODEL_TOOL_LOOP stays off when unified onEvent is wired');

  // 5. Dispatch preserves outputLimit from onEvent + switchOffer on MODEL_OUTPUT_TRUNCATED.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-outlimit-dispatch-'));
  const store = openWorkspace(dir);
  try {
    for (const [cid, mid] of [
      ['codex-1', 'gpt-5-codex'],
      ['codex-2', 'gpt-5-codex-mini'],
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
      id: 'route-outlimit',
      version: 1,
      name: 'OutLimit Route',
      kind: 'modelRoute',
      strategy: 'priority',
      autoFallback: false,
      enabled: true,
      windows: [],
      candidates: [
        { connectionId: 'codex-1', modelId: 'gpt-5-codex', enabled: true, weight: 1 },
        { connectionId: 'codex-2', modelId: 'gpt-5-codex-mini', enabled: true, weight: 1 },
      ],
    });
    const run: Run = {
      id: 'run-outlimit',
      status: 'running',
      lastSeq: 0,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'req-outlimit',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'analyze' },
      },
    };
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          codex: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['codex']['run']>[0]) => {
              input.sent();
              input.accepted();
              input.onEvent?.({
                kind: 'output_limit',
                details: { outputTokens: 4096, reasoningTokens: 4096, reasoningDominated: true },
              });
              throw new RunError('MODEL_OUTPUT_TRUNCATED', 'failed', false, { reason: 'MAX_OUTPUT_TOKENS' });
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run,
          prepared: {
            messages: [{ role: 'user', content: 'analyze' }],
            selection: { kind: 'modelRoute', routeId: 'route-outlimit' },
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
      ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_OUTPUT_TRUNCATED' &&
        (err.details?.outputLimit as { reasoningTokens?: number; reasoningDominated?: boolean } | undefined)
          ?.reasoningTokens === 4096 &&
        Boolean(err.details?.switchOffer),
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR follow-up: effort=none disables thinking, wrap-up counts non-steer waves & preserves JSON stubs, idle skips sleep drift, and listAllRunSteps preserves child_run metadata', async () => {
  // 1. P0-2: effort === 'none' explicitly disables default-on thinking providers without throwing.
  const qwenOut = applyOpenAiChatCompat(
    { model: 'qwen3', messages: [] },
    {
      maxTokensField: 'max_tokens',
      supportsReasoningEffort: false,
      requiresReasoningContentOnAssistantMessages: false,
      forceAdaptiveThinking: false,
      stripAnthropicThinkingDisplay: false,
      thinkingPatchMode: 'qwen_enable_thinking',
    },
    'none',
  );
  assert.equal(qwenOut.enable_thinking, false);

  const zhipuOut = applyOpenAiChatCompat(
    { model: 'glm-4.5', messages: [] },
    {
      maxTokensField: 'max_tokens',
      supportsReasoningEffort: false,
      requiresReasoningContentOnAssistantMessages: false,
      forceAdaptiveThinking: false,
      stripAnthropicThinkingDisplay: false,
      thinkingPatchMode: 'zhipu_thinking',
    },
    'none',
  );
  assert.deepEqual(zhipuOut.thinking, { type: 'disabled' });

  // 2. P1-1: Native waves when !canSteer still advance wrap-up wave count so next bridged wave gets runtimeNotice.
  const waveGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-wave-count',
    modelId: 'codex-test',
    harnessKind: 'codex',
    tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
    wrapUpOptions: {
      softWaves: 2,
      softCalls: 99,
      softMinElapsedMs: 0,
      softElapsedMs: 999_999,
      finalWaves: 10,
      finalCalls: 99,
      finalMinElapsedMs: 0,
      finalElapsedMs: 999_999,
      now: () => 0,
    },
    canWrapUpSteer: () => false,
  });
  for (let i = 1; i <= 3; i += 1) {
    waveGuards.onRuntimeEvent({
      kind: 'native_tool_start',
      callId: `nw-${i}`,
      toolName: 'codex:webSearch',
      input: { query: `q${i}` },
      effectClass: 'readonly',
    });
    waveGuards.onRuntimeEvent({ kind: 'native_tool_end', callId: `nw-${i}`, output: 'ok', isError: false });
  }
  waveGuards.onToolStart('bw-4', 'read_file', { path: 'a.txt' }, 'readonly');
  const decorated = waveGuards.onToolFinish('bw-4', { content: 'hello' }, false) as {
    content: string;
    runtimeNotice?: string;
  };
  assert.equal(decorated.content, 'hello');
  assert.match(String(decorated.runtimeNotice), /Runtime pacing advisory:/);
  waveGuards.dispose();

  // 3. P1-5: WrapUpNudge preserves valid JSON when applied to a ContinuationCompactor JSON stub.
  const stubCtrl = new WrapUpNudgeController({
    softWaves: 1,
    softCalls: 1,
    softMinElapsedMs: 0,
    softElapsedMs: 999_999,
    finalWaves: 10,
    finalCalls: 10,
    finalMinElapsedMs: 0,
    finalElapsedMs: 999_999,
    now: () => 0,
  });
  assert.equal(stubCtrl.observeWave(['stub-1']), 'soft');
  const stubJson = JSON.stringify({
    toolName: 'browser_read',
    compactedInContinuation: true,
    resultId: 'res_123',
  });
  const chatPatched = applyWrapUpNudgeToChatContinuation(
    [{ role: 'tool', tool_call_id: 'stub-1', content: stubJson }],
    stubCtrl,
  );
  const parsedStub = JSON.parse(String(chatPatched[0]!.content)) as {
    compactedInContinuation: boolean;
    resultId: string;
    runtimeNotice?: string;
  };
  assert.equal(parsedStub.compactedInContinuation, true);
  assert.equal(parsedStub.resultId, 'res_123');
  assert.match(String(parsedStub.runtimeNotice), /Runtime pacing advisory:/);

  // 4. P1-3: completion() idleTimer skips system sleep drift (> timeout + 30s) and re-arms instead of rejecting.
  const origDateNow = Date.now;
  let clockOffset = 0;
  Date.now = () => origDateNow() + clockOffset;
  try {
    const c = completion<string>(new AbortController().signal, () => {}, 30);
    // Simulate a 45s system suspend occurring while the 30ms idle timer was armed.
    clockOffset = 45_000;
    await new Promise((r) => setTimeout(r, 45));
    c.resolve('survived-sleep');
    assert.equal(await c.promise, 'survived-sleep');
  } finally {
    Date.now = origDateNow;
  }

  // 5. P2-1: listAllRunSteps preserves summary, outputBytes, outputTruncated, and child_run link metadata from run_events.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-steps-meta-'));
  const store = openWorkspace(dir);
  try {
    const run: Run = {
      id: 'run-meta-1',
      status: 'succeeded',
      lastSeq: 2,
      createdAt: 1000,
      text: 'done',
      steps: [],
      request: {
        requestId: 'req-meta-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'go' },
      },
    };
    store.append({
      runId: run.id,
      seq: 1,
      type: 'tool_end',
      payload: {
        stepId: 'child-1',
        kind: 'child_run',
        name: 'call_bot',
        label: 'Delegate to Analyst',
        status: 'confirmed',
        startedAt: 1000,
        endedAt: 1500,
        summary: 'Completed delegation',
        outputBytes: 2048,
        outputTruncated: true,
        childRunId: 'run-child-99',
        targetBotId: 'bot-analyst',
        targetBotName: 'Analyst',
      },
    });
    const page = listAllRunSteps(store, run, { offset: 0, limit: 10 });
    assert.equal(page.steps.length, 1);
    const step = page.steps[0] as unknown as Record<string, unknown>;
    assert.equal(step.summary, 'Completed delegation');
    assert.equal(step.outputBytes, 2048);
    assert.equal(step.outputTruncated, true);
    assert.equal(step.childRunId, 'run-child-99');
    assert.equal(step.targetBotId, 'bot-analyst');
    assert.equal(step.targetBotName, 'Analyst');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
