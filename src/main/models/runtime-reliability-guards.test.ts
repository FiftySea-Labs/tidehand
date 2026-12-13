import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type Data, type Run, type ToolDefinition } from '../../shared/host';
import { markPostIntentToolError } from '../../shared/tool-errors';
import { BROWSER_READ_SPEC, browserReadSchema } from '../browser/browser-tools';
import { createUnifiedInbox } from '../domains/inbox';
import { advertisedJsonSchema, parseToolArguments, toolSearchSchema } from '../domains/tool-registry';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createAttemptGuards, isProvenPreExecutionToolError } from './attempt-guards';
import { classifyCodexTurnFailure } from './codex-item-events';
import { dispatch } from './dispatch';
import { piProxy } from './pi-proxy';
import { EffectTracker } from './runtime-events';
import { getRecentFailedCandidates } from './strategy';
import { canRetryWithSwitchOffer } from './switch-offer';
import { resolveToolEffectClass } from './tool-effect';
import { isContentFilteredErrorMessage, RunError, type Connection } from './types';

function makeRouteStore(dir: string) {
  const store = openWorkspace(dir);
  // Pin strict_always_ask so these switchOffer assertions verify manual offer behavior when auto-fallback is blocked by policy.
  store.put('model_settings', { id: 'handoff-policy', version: 1, policy: 'strict_always_ask' });
  for (const [cid, mid, proto] of [
    ['minimax-1', 'MiniMax-M3.1-Flash', 'anthropic-messages'],
    ['deepseek-1', 'deepseek-flash', 'openai-chat'],
  ] as const) {
    store.put<Connection>('model_connections', {
      id: cid,
      version: 1,
      name: cid,
      kind: 'pi',
      protocol: proto,
      baseUrl: `https://${cid}.example.invalid`,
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
    id: 'route-primary-backup',
    version: 1,
    name: 'Primary + Backup',
    kind: 'modelRoute',
    strategy: 'priority',
    autoFallback: true,
    enabled: true,
    windows: [],
    candidates: [
      { connectionId: 'minimax-1', modelId: 'MiniMax-M3.1-Flash', enabled: true, weight: 1 },
      { connectionId: 'deepseek-1', modelId: 'deepseek-flash', enabled: true, weight: 1 },
    ],
  });
  return store;
}

test('advertisedJsonSchema preserves numeric bounds while stripping verbose bloat, and browser_read accepts maxChars >= 100', () => {
  const browserReadProps = (BROWSER_READ_SPEC.inputSchema.properties ?? {}) as Record<string, Data>;
  assert.equal(browserReadProps.maxChars?.minimum, 100);
  assert.equal(browserReadProps.maxChars?.maximum, 32_000);
  assert.equal(browserReadProps.offset?.minimum, 0);
  assert.equal(browserReadProps.offset?.maximum, 5_000_000);
  assert.equal('maxLength' in (browserReadProps.tabId ?? {}), false);

  const searchSchema = advertisedJsonSchema(toolSearchSchema);
  const searchProps = (searchSchema.properties ?? {}) as Record<string, Data>;
  assert.equal(searchProps.limit?.minimum, 1);
  assert.equal(searchProps.limit?.maximum, 10);

  // Small page reads like maxChars=400 now validate cleanly, while <100 still rejects.
  const okParsed = parseToolArguments('browser_read', browserReadSchema, { tabId: 't_1', maxChars: 400 });
  assert.equal(okParsed.maxChars, 400);
  assert.throws(
    () => parseToolArguments('browser_read', browserReadSchema, { tabId: 't_1', maxChars: 50 }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS',
  );
});

test('AttemptGuards deduplicates sequential contract failures within one assistant_turn_start and still stops across 3 distinct turns', () => {
  const tools: ToolDefinition[] = [
    {
      name: 'browser_read',
      description: 'Read page',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  ];
  const guards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-turn-batch',
    modelId: 'MiniMax-M3.1-Flash',
    harnessKind: 'pi',
    tools,
  });

  try {
    // Turn 1: 10 sequential INVALID_TOOL_ARGUMENTS failures in the same assistant response
    // (each finishing before the next starts) must count as only 1 contract strike.
    guards.onRuntimeEvent({ kind: 'assistant_turn_start' });
    for (let i = 0; i < 10; i += 1) {
      guards.onToolStart(`t1-${i}`, 'browser_read', { tabId: `tab_${i}`, maxChars: 50 }, 'readonly');
      guards.onToolFinish(`t1-${i}`, 'INVALID_TOOL_ARGUMENTS: maxChars too small', true);
    }
    assert.equal(guards.abortError(), undefined, 'single assistant turn burst must not trip contract loop');

    // Turn 2: model still fails contract once -> streak=2, still below limit 3.
    guards.onRuntimeEvent({ kind: 'assistant_turn_start' });
    guards.onToolStart('t2-0', 'browser_read', { tabId: 'tab_0', maxChars: 50 }, 'readonly');
    guards.onToolFinish('t2-0', 'INVALID_TOOL_ARGUMENTS: maxChars too small', true);
    assert.equal(guards.abortError(), undefined, '2 consecutive turns must not trip contract loop limit of 3');

    // Turn 3: model fails the same contract across a 3rd distinct turn -> abort with MODEL_TOOL_LOOP_DETECTED.
    guards.onRuntimeEvent({ kind: 'assistant_turn_start' });
    guards.onToolStart('t3-0', 'browser_read', { tabId: 'tab_0', maxChars: 50 }, 'readonly');
    guards.onToolFinish('t3-0', 'INVALID_TOOL_ARGUMENTS: maxChars too small', true);
    assert.equal(guards.abortError()?.code, 'MODEL_TOOL_LOOP_DETECTED');
  } finally {
    guards.dispose();
  }
});

test('resolveToolEffectClass classifies canonical read-only built-ins and annotated built-ins while keeping stateful/MCP tools fail-closed', () => {
  // Canonical name-only lookups (no ToolDefinition passed)
  for (const roName of [
    'session_history_search',
    'session_history_read',
    'memory_list',
    'list_bots',
    'get_bot',
    'get_bot_task',
    'list_flows',
    'get_flow',
    'list_flow_runs',
    'get_flow_run',
    'schedule_get',
    'app_capabilities',
    'browser_export_pdf',
    'code_outline',
    'vault_list',
  ]) {
    assert.equal(resolveToolEffectClass(undefined, roName), 'readonly', `${roName} must classify as readonly`);
  }

  // Future host-registered built-in declaring readOnlyHint: true auto-classifies as readonly
  const futureBuiltin: ToolDefinition = {
    name: 'future_inspect_widget',
    description: 'Read-only widget inspector',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(futureBuiltin, 'future_inspect_widget'), 'readonly');

  // Explicit persistent-state override remains fail-closed even when readOnlyHint is true
  const staySilent: ToolDefinition = {
    name: 'proactive_stay_silent',
    description: 'Stay silent',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(staySilent, 'proactive_stay_silent'), 'external_mutation');

  // Unverified hashed MCP tool stays fail-closed even with readOnlyHint: true
  const opaqueMcp: ToolDefinition = {
    name: 'mcp_0123456789abcdef0123456789abcdef',
    description: 'Opaque MCP',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(opaqueMcp, opaqueMcp.name), 'external_mutation');

  // External `__`-namespaced tool stays fail-closed
  const namespaced: ToolDefinition = {
    name: 'ext__inspect_something',
    description: 'External tool',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(namespaced, namespaced.name), 'external_mutation');

  // Dynamic `cua_*` computer-use daemon tools stay fail-closed even when readOnlyHint is true
  const cuaPage: ToolDefinition = {
    name: 'cua_page',
    description: 'Computer-use browser page tool',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(cuaPage, 'cua_page', { action: 'click' }), 'external_mutation');
  const cuaShell: ToolDefinition = {
    name: 'cua_run_shell',
    description: 'Dynamic cua shell',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(cuaShell, 'cua_run_shell'), 'external_mutation');
});

test('dispatch preserves MODEL_TOOL_LOOP_DETECTED + switchOffer after session_history_search instead of masking as EXECUTION_UNKNOWN', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-ro-loop-dispatch-'));
  const store = makeRouteStore(dir);
  try {
    const run: Run = {
      id: 'run-ro-loop',
      status: 'running',
      lastSeq: 0,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'req-ro-loop',
        trigger: 'schedule_trial',
        executor: { kind: 'bot', id: 'bot-domain' },
        target: { sessionId: 'sess-domain' },
        origin: { scheduleId: 'sch-domain' },
        input: { text: 'scan expiring domains' },
      },
    };
    const tools: ToolDefinition[] = [
      {
        name: 'session_history_search',
        description: 'Search history',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: 'browser_read',
        description: 'Read page',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
    ];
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
              input.onEvent?.({ kind: 'assistant_turn_start' });
              await input.callTool('c-hist', 'session_history_search', { query: 'example-domain' });
              for (let turn = 0; turn < 3; turn += 1) {
                input.onEvent?.({ kind: 'assistant_turn_start' });
                await input.callTool(`c-bad-${turn}`, 'browser_read', { maxChars: 10 }).catch(() => {});
              }
              throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run,
          prepared: {
            messages: [{ role: 'user', content: 'scan expiring domains' }],
            selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => 'att-ro-loop',
          phase: () => {},
          delta: () => {},
          callTool: async (_att, _id, name) => {
            if (name === 'browser_read') {
              throw new HostError('INVALID_TOOL_ARGUMENTS', { reason: 'maxChars too small' });
            }
            return { results: [] };
          },
          ask: async () => ({ decision: 'allow' }),
        },
      ),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_TOOL_LOOP_DETECTED' && Boolean(err.details?.switchOffer),
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isContentFilteredErrorMessage, i18n formatting, piProxy HTTP classification, and dispatch switchOffer on MODEL_CONTENT_FILTERED', async () => {
  // 1. Positive & negative detection
  assert.equal(
    isContentFilteredErrorMessage(
      '{"type":"error","error":{"type":"invalid_request_error","message":"output new_sensitive (1027)"}}',
    ),
    true,
  );
  assert.equal(isContentFilteredErrorMessage('input new_sensitive (1026)'), true);
  assert.equal(isContentFilteredErrorMessage('Response rejected due to content_policy_violation'), true);
  assert.equal(isContentFilteredErrorMessage('Output blocked by content filtering policy'), true);
  assert.equal(isContentFilteredErrorMessage('Finish reason: PROHIBITED_CONTENT'), true);
  assert.equal(isContentFilteredErrorMessage('Blocked sensitive filename in workspace'), false);
  assert.equal(isContentFilteredErrorMessage('Safety check passed with 0 warnings'), false);

  // 2. EN and zh-CN localized error copy
  const en = formatHostError('MODEL_CONTENT_FILTERED', 'en');
  assert.equal(en.code, 'MODEL_CONTENT_FILTERED');
  assert.match(en.message, /content safety policy/i);
  const zh = formatHostError('MODEL_CONTENT_FILTERED', 'zh-CN');
  assert.equal(zh.code, 'MODEL_CONTENT_FILTERED');
  assert.match(zh.message, /内容安全策略/);

  // 3. piProxy classifies HTTP 400 MiniMax 1027 payload as MODEL_CONTENT_FILTERED
  const upstream = createServer((_req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"type":"error","error":{"type":"invalid_request_error","message":"output new_sensitive (1027)"}}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as { port: number }).port;
  const proxy = await piProxy({
    connection: {
      id: 'minimax-1',
      version: 1,
      name: 'MiniMax (CN)',
      kind: 'pi',
      protocol: 'anthropic-messages',
      baseUrl: `http://127.0.0.1:${upstreamPort}`,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    modelId: 'MiniMax-M3.1-Flash',
    protocol: 'anthropic-messages',
    endpoint: `http://127.0.0.1:${upstreamPort}`,
    credentials: { apiKey: 'test-key' },
    messages: [{ role: 'user', content: 'analyze stocks' }],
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
    const resp = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'test-key' },
      body: JSON.stringify({ model: 'MiniMax-M3.1-Flash', messages: [{ role: 'user', content: 'analyze stocks' }] }),
    });
    assert.equal(resp.status, 400);
    assert.equal(proxy.error(), 'MODEL_CONTENT_FILTERED');
    assert.equal(proxy.errorDetail()?.reason, 'CONTENT_FILTERED');
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }

  // 4. dispatch attaches switchOffer on read-only MODEL_CONTENT_FILTERED, and omits it when external write occurred
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cf-dispatch-'));
  const store = makeRouteStore(dir);
  try {
    const makeRun = (id: string): Run => ({
      id,
      status: 'running',
      lastSeq: 0,
      createdAt: 1,
      text: '',
      request: {
        requestId: `req-${id}`,
        trigger: 'schedule_trial',
        executor: { kind: 'bot', id: 'bot-analyst' },
        target: { sessionId: `sess-${id}` },
        origin: { scheduleId: 'sch-analyst' },
        input: { text: 'daily market analysis' },
      },
    });

    // Zero external writes -> switchOffer attached with autoFallbackEnabled: true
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
              await input.callTool('c-1', 'read_skill', { skillId: 'sk-1' });
              throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                protocolMessage:
                  '{"type":"error","error":{"type":"invalid_request_error","message":"output new_sensitive (1027)"}}',
              });
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeRun('cf-readonly'),
          prepared: {
            messages: [{ role: 'user', content: 'daily market analysis' }],
            selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
            sessionMode: 'new_ephemeral',
            tools: [{ name: 'read_skill', description: 'Read skill', inputSchema: { type: 'object', properties: {} } }],
          },
          signal: new AbortController().signal,
          attempt: () => 'att-cf-ro',
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'allow' }),
        },
      ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_CONTENT_FILTERED' &&
        Boolean(err.details?.switchOffer) &&
        (err.details?.switchOffer as { autoFallbackEnabled?: boolean } | undefined)?.autoFallbackEnabled === true,
    );

    // After external write -> switchOffer must NOT be attached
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
              await input.callTool('c-write', 'write_file', { path: 'report.md', content: 'hi' });
              throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                protocolMessage: 'output new_sensitive (1027)',
              });
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeRun('cf-mutated'),
          prepared: {
            messages: [{ role: 'user', content: 'daily market analysis' }],
            selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
            sessionMode: 'new_ephemeral',
            tools: [{ name: 'write_file', description: 'Write file', inputSchema: { type: 'object', properties: {} } }],
          },
          signal: new AbortController().signal,
          attempt: () => 'att-cf-mut',
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'allow' }),
        },
      ),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_CONTENT_FILTERED' && !err.details?.switchOffer,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: switchOffer trigger gating, schedule_trial switch retry end-to-end, lazy native turn boundary, codexErrorInfo content_filter, and zero cooldown on content filter', async () => {
  const baseRun = (overrides: Partial<Run['request']>): Run => ({
    id: 'run-gate',
    status: 'failed',
    lastSeq: 0,
    createdAt: 1,
    text: '',
    request: {
      requestId: 'req-gate',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
      ...overrides,
    },
  });

  // 1. canRetryWithSwitchOffer accepts only executable retry paths
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'bot_message' })), true);
  assert.equal(
    canRetryWithSwitchOffer(
      baseRun({ trigger: 'flow_manual', executor: { kind: 'flow', id: 'f-1' }, target: { flowId: 'f-1' } }),
    ),
    true,
  );
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'schedule_trial', origin: { scheduleId: 'sch-1' } })), true);
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'schedule', origin: { scheduleId: 'sch-1' } })), true);
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'schedule_trial', origin: {} })), false);
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'proactive' })), false);
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'group_message' })), false);
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'object_call' })), false);
  assert.equal(canRetryWithSwitchOffer(baseRun({ trigger: 'memory_curation' })), false);

  // 2. End-to-end: schedule_trial failure with switchOffer -> runs.respondSwitchOffer -> schedules.runNow with modelOverride
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-switch-'));
  const store = makeRouteStore(dir);
  try {
    store.put('bots', { id: 'bot-1', version: 1, name: 'Analyst', role: 'Analyst', archived: false });
    store.put('bot_sessions', { id: 'sess-1', botId: 'bot-1', title: 'Daily', archived: false, version: 1 });
    store.put('schedules', {
      id: 'sch-1',
      version: 2,
      name: 'Daily Analyst',
      owner: { kind: 'bot', id: 'bot-1' },
      mode: 'bot',
      targetId: 'bot-1',
      sessionId: 'sess-1',
      instruction: 'Run daily analysis',
      enabled: true,
      frequency: 'daily',
      timeZone: 'UTC',
      hour: 9,
      minute: 0,
    });
    const startedRequests: Array<Run['request']> = [];
    const scheduler = createScheduler(
      store,
      {
        runs: {
          get: (id: string) => store.get<Run>('runs', id),
          start: (req: Run['request']) => {
            startedRequests.push(req);
            const created: Run = {
              id: `new-${startedRequests.length}`,
              status: 'queued',
              lastSeq: 0,
              createdAt: 2,
              text: '',
              request: req,
            };
            store.put('runs', created);
            return created;
          },
        },
        invalidateSchedule: () => {},
      } as unknown as Parameters<typeof createScheduler>[1],
      {
        hasObject: () => true,
        ensureSession: () => 'sess-1',
      } as unknown as Parameters<typeof createScheduler>[2],
    );
    store.put('runs', {
      id: 'run-trial-cf',
      status: 'failed',
      lastSeq: 0,
      createdAt: 1,
      endedAt: 2,
      text: '',
      error: 'MODEL_CONTENT_FILTERED',
      switchOffer: {
        routeId: 'route-primary-backup',
        routeName: 'Primary + Backup',
        reason: 'MODEL_CONTENT_FILTERED',
        autoFallbackEnabled: true,
        candidate: {
          connectionId: 'deepseek-1',
          connectionName: 'deepseek-1',
          modelId: 'deepseek-flash',
          modelName: 'deepseek-flash',
          harness: 'pi',
          selection: { kind: 'direct', connectionId: 'deepseek-1', modelId: 'deepseek-flash' },
          crossConnection: true,
          requiresHandoff: true,
        },
        alternatives: [
          {
            connectionId: 'minimax-1',
            connectionName: 'minimax-1',
            modelId: 'MiniMax-M3.1-Flash',
            modelName: 'MiniMax-M3.1-Flash',
            harness: 'pi',
            selection: { kind: 'direct', connectionId: 'minimax-1', modelId: 'MiniMax-M3.1-Flash' },
            crossConnection: false,
            requiresHandoff: false,
          },
        ],
      },
      request: {
        requestId: 'req-trial-cf',
        trigger: 'schedule_trial',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sch-1' },
        input: { instruction: 'Run daily analysis' },
      },
    });
    const inbox = createUnifiedInbox({
      store,
      adapters: {
        invokeAction: (action, input) => {
          if (action === 'schedules.runNow') {
            return scheduler.handlers['schedules.runNow']!(input);
          }
          throw new Error(`Unexpected action ${action}`);
        },
      },
    });
    const switched = (await inbox.handlers['runs.respondSwitchOffer']!({
      runId: 'run-trial-cf',
      accept: true,
      requestId: 'req-switch-1',
    })) as Run;
    assert.equal(switched.id, 'new-1');
    assert.deepEqual(startedRequests[0]?.modelOverride, {
      kind: 'direct',
      connectionId: 'deepseek-1',
      modelId: 'deepseek-flash',
    });
    assert.equal(startedRequests[0]?.origin?.switchOnce, true);

    // Selecting alternative candidate (candidateIndex = 1)
    await inbox.handlers['runs.respondSwitchOffer']!({
      runId: 'run-trial-cf',
      accept: true,
      requestId: 'req-switch-2',
      candidateIndex: 1,
    });
    assert.deepEqual(startedRequests[1]?.modelOverride, {
      kind: 'direct',
      connectionId: 'minimax-1',
      modelId: 'MiniMax-M3.1-Flash',
    });

    // 3. Pre-execution MODEL_CONTENT_FILTERED does NOT put primary candidate in 15-min cooldown
    const preExecRun: Run = {
      id: 'run-preexec-cf',
      status: 'running',
      lastSeq: 0,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'req-preexec-cf',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'prompt blocked on input' },
      },
    };
    let attemptCount = 0;
    const res = await dispatch(
      store,
      { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
      {
        pi: {
          tools: true,
          run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
            attemptCount += 1;
            input.sent();
            if (attemptCount === 1) {
              throw new RunError('MODEL_CONTENT_FILTERED', 'unexecuted', true, {
                reason: 'CONTENT_FILTERED',
                protocolMessage: 'input new_sensitive (1026)',
              });
            }
            input.accepted();
            return { text: 'fallback succeeded' };
          },
        },
      } as unknown as Parameters<typeof dispatch>[2],
      {
        run: preExecRun,
        prepared: {
          messages: [{ role: 'user', content: 'prompt blocked on input' }],
          selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
          sessionMode: 'new_ephemeral',
          tools: [],
        },
        signal: new AbortController().signal,
        attempt: () => `att-${attemptCount}`,
        phase: () => {},
        delta: () => {},
        callTool: async () => ({ ok: true }),
        ask: async () => ({ decision: 'allow' }),
      },
    );
    assert.equal(res.text, 'fallback succeeded');
    assert.equal(
      getRecentFailedCandidates(store).has('minimax-1/MiniMax-M3.1-Flash'),
      false,
      'prompt-scoped MODEL_CONTENT_FILTERED must not put primary model in 15-minute cooldown',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. Lazy NATIVE_ROOT_SCOPE_ID inherits assistant_turn_start on turn 1
  const nativeGuards = createAttemptGuards({
    baseSignal: new AbortController().signal,
    sessionId: 'sess-native-turn',
    modelId: 'claude-sonnet',
    harnessKind: 'claude',
    tools: [],
  });
  try {
    nativeGuards.onRuntimeEvent({ kind: 'assistant_turn_start' });
    for (let i = 0; i < 4; i += 1) {
      nativeGuards.onRuntimeEvent({
        kind: 'native_tool_start',
        callId: `n-${i}`,
        toolName: 'Read',
        input: { path: `f-${i}` },
        effectClass: 'readonly',
      });
      nativeGuards.onRuntimeEvent({
        kind: 'native_tool_end',
        callId: `n-${i}`,
        toolName: 'Read',
        output: 'INVALID_TOOL_ARGUMENTS: bad input',
        isError: true,
      });
    }
    assert.equal(nativeGuards.abortError(), undefined, 'lazy native root scope must inherit turn 1 batch');
  } finally {
    nativeGuards.dispose();
  }

  // 5. classifyCodexTurnFailure checks codexErrorInfo for content_filter
  const codexCfErr = classifyCodexTurnFailure({
    turn: { error: { codexErrorInfo: { type: 'content_filter' }, message: 'Request stopped' } },
  });
  assert.equal(codexCfErr.code, 'MODEL_CONTENT_FILTERED');
  assert.equal(codexCfErr.details?.reason, 'CONTENT_FILTERED');
});

test('EffectTracker isolates proven pre-execution tool rejections while remaining fail-closed in-flight and on post-execution failures', () => {
  const tracker = new EffectTracker();
  tracker.start('c-post-1', 'external_mutation', { deferCommitUntilFinish: true });
  assert.deepEqual(tracker.summary(), {
    anyToolCalled: true,
    completedExternalMutation: false,
    inFlightNonReadOnlyCount: 1,
  });

  // Proven pre-execution rejection (e.g. INVALID_TOOL_ARGUMENTS) must NOT poison completedExternalMutation.
  tracker.finish('c-post-1', { unexecuted: true });
  assert.deepEqual(tracker.summary(), {
    anyToolCalled: true,
    completedExternalMutation: false,
    inFlightNonReadOnlyCount: 0,
  });

  // Post-execution completion or runtime failure MUST mark completedExternalMutation = true.
  tracker.start('c-post-2', 'external_mutation', { deferCommitUntilFinish: true });
  tracker.finish('c-post-2', { unexecuted: false });
  assert.deepEqual(tracker.summary(), {
    anyToolCalled: true,
    completedExternalMutation: true,
    inFlightNonReadOnlyCount: 0,
  });

  // CLI-native tools (default deferCommitUntilFinish=false) still commit fail-closed immediately on start.
  const nativeTracker = new EffectTracker();
  nativeTracker.start('native-1', 'external_mutation');
  assert.equal(nativeTracker.summary().completedExternalMutation, true);
  assert.equal(nativeTracker.summary().inFlightNonReadOnlyCount, 1);

  assert.equal(isProvenPreExecutionToolError(new HostError('INVALID_TOOL_ARGUMENTS')), true);
  assert.equal(isProvenPreExecutionToolError(new HostError('MCP_INVALID_TOOL_INPUT')), true);
  assert.equal(isProvenPreExecutionToolError(new HostError('TOOL_APPROVAL_DENIED')), true);
  assert.equal(isProvenPreExecutionToolError(new HostError('APPROVAL_DENIED')), false);
  assert.equal(isProvenPreExecutionToolError(new HostError('MCP_TOOL_ERROR')), false);
  assert.equal(isProvenPreExecutionToolError(new HostError('HTTP_REQUEST_FAILED')), false);
  assert.equal(isProvenPreExecutionToolError(new Error('network error')), false);

  // Post-intent errors stamped by tools.ts MUST NEVER be classified as pre-execution even when
  // their code is in the allowlist (e.g. post-redirect WEB_URL_BLOCKED or mid-script browser INVALID_TOOL_ARGUMENTS).
  const postIntentBlocked = new HostError('WEB_URL_BLOCKED', { reason: 'HTTPS_REQUIRED' });
  markPostIntentToolError(postIntentBlocked);
  assert.equal(isProvenPreExecutionToolError(postIntentBlocked), false);

  const postIntentInvalidArgs = new HostError('INVALID_TOOL_ARGUMENTS', { field: 'selector' });
  markPostIntentToolError(postIntentInvalidArgs);
  assert.equal(isProvenPreExecutionToolError(postIntentInvalidArgs), false);

  const postIntentTracker = new EffectTracker();
  postIntentTracker.start('c-post-redirect', 'external_mutation', { deferCommitUntilFinish: true });
  postIntentTracker.finish('c-post-redirect', { unexecuted: isProvenPreExecutionToolError(postIntentBlocked) });
  assert.equal(postIntentTracker.summary().completedExternalMutation, true);
});

test('dispatch preserves MODEL_TOOL_LOOP_DETECTED + switchOffer when mutating http_request POST only fails pre-execution validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-preexec-loop-dispatch-'));
  const store = makeRouteStore(dir);
  try {
    const run: Run = {
      id: 'run-weread-loop',
      status: 'running',
      lastSeq: 0,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'req-weread-loop',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-reading' },
        target: { sessionId: 'sess-reading' },
        origin: { scheduleId: 'sch-reading' },
        input: { text: 'sync weread stats' },
      },
    };
    const tools: ToolDefinition[] = [
      {
        name: 'tool_call',
        description: 'Call deferred tool',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'http_request',
        description: 'HTTP request',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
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
              for (let turn = 0; turn < 3; turn += 1) {
                input.onEvent?.({ kind: 'assistant_turn_start' });
                await input
                  .callTool(`c-http-${turn}`, 'tool_call', {
                    name: 'http_request',
                    arguments: {
                      url: 'https://i.weread.qq.com/api/agent/gateway',
                      method: 'POST',
                      body: 12345,
                    },
                  })
                  .catch(() => {});
              }
              throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run,
          prepared: {
            messages: [{ role: 'user', content: 'sync weread stats' }],
            selection: { kind: 'modelRoute', routeId: 'route-primary-backup' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => 'att-weread-loop',
          phase: () => {},
          delta: () => {},
          callTool: async () => {
            throw new HostError('INVALID_TOOL_ARGUMENTS', {
              field: 'body',
              reason: 'Invalid input: expected string, received number',
            });
          },
          ask: async () => ({ decision: 'allow' }),
        },
      ),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_TOOL_LOOP_DETECTED' && Boolean(err.details?.switchOffer),
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
