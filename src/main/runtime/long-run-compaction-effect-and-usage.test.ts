import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type Domains, type Models, type Run, type ToolDefinition } from '../../shared/host';
import { isReasoningDominatedOutputLimit, parseOutputLimitDetails } from '../../shared/models/output-limit';
import { INBOX_WATCHED_SCOPES } from '../domains/inbox-types';
import { formatImFailureNotice } from '../channels/offline-error-helpers';
import { runsAndFailuresSourceProvider } from '../domains/inbox-sources';
import { createToolResultCache } from '../domains/tool-result-cache';
import { ContinuationCompactor } from '../models/continuation-compactor';
import { dispatch } from '../models/dispatch';
import { resolveToolEffectClass } from '../models/tool-effect';
import { RunError } from '../models/types';
import { queryInboxRunProjections } from '../storage/indexed-queries';
import { openWorkspace } from '../storage/sqlite';
import { clearUsageLedger, pruneUsageLedger, recordRunToLedger } from '../usage/ledger';
import { aggregateRunUsageReceipts, recordRunUsageReceipt } from '../usage/receipts';
import { createLiveRunUsageTracker } from './live-run-usage';
import { createRuntime } from './runs';

test('AC-5: ContinuationCompactor defers when native compaction is enabled and spills losslessly to tool-result-cache when compacting', () => {
  const cache = createToolResultCache();
  const runId = 'run-compactor-ac5';

  // 1. 1M context model with native auto-compaction enabled must NOT prematurely shred 180K chars of tool output.
  const nativeCompactor = new ContinuationCompactor({
    contextWindow: 1_000_000,
    nativeAutoCompactionEnabled: true,
    spillToCache: (toolName, rawText) => cache.cacheRawText(runId, toolName, rawText),
  });
  const rulesPageText = `RULES_HEADER\n${'Rule detail line.\n'.repeat(10_000)}RULES_FOOTER`;
  assert.ok(rulesPageText.length > 170_000);
  const nativeItems = [
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call-rules', content: rulesPageText }],
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `call-${idx}`, content: `Short result ${idx}` }],
    })),
  ];
  const nativeRes = nativeCompactor.compactAnthropicContinuation(
    nativeItems,
    new Map([['call-rules', 'mcp_notion_fetch']]),
  );
  assert.equal(nativeRes.compactedCount, 0);
  const firstBlock = (nativeRes.items[0]!.content as Array<{ content: string }>)[0]!;
  assert.equal(firstBlock.content, rulesPageText);

  // 2. When fallback compactor exceeds its trigger budget, it spills full text to cache with a lossless resultId.
  const fallbackCompactor = new ContinuationCompactor({
    contextWindow: 128_000,
    triggerChars: 10_000,
    targetChars: 5_000,
    keepRecentTools: 2,
    spillToCache: (toolName, rawText) => cache.cacheRawText(runId, toolName, rawText),
  });
  const longDoc = `START_MARKER_${'Important specification text. '.repeat(500)}_END_MARKER`;
  const chatItems = [
    { role: 'tool', tool_call_id: 'c-1', content: longDoc },
    { role: 'tool', tool_call_id: 'c-2', content: 'recent-1' },
    { role: 'tool', tool_call_id: 'c-3', content: 'recent-2' },
  ];
  const compacted = fallbackCompactor.compactChatContinuation(chatItems, new Map([['c-1', 'mcp_notion_fetch']]));
  assert.equal(compacted.compactedCount, 1);
  const stub = JSON.parse(String(compacted.items[0]!.content)) as {
    compactedInContinuation: boolean;
    resultId: string;
    totalChars: number;
    hint: string;
  };
  assert.equal(stub.compactedInContinuation, true);
  assert.ok(stub.resultId.startsWith('res_'));
  assert.equal(stub.totalChars, longDoc.length);
  assert.match(stub.hint, /tool_call\(\{ name: "read_tool_result"/);

  // Re-reading via read_tool_result returns 100% lossless content.
  let rebuilt = '';
  let offset = 0;
  for (;;) {
    const page = cache.read(runId, { resultId: stub.resultId, offset, maxChars: 12_000 });
    rebuilt += String(page.content);
    if (!page.hasMore) break;
    offset = Number(page.nextOffset);
  }
  assert.equal(rebuilt, longDoc);
});

test('AC-6: resolveToolEffectClass enforces fail-closed 3-tier classification and dispatch preserves real timeout code for read-only runs', async () => {
  const mcpReadOnly: ToolDefinition = {
    name: 'mcp_notion_fetch',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  const mcpWrite: ToolDefinition = {
    name: 'mcp_notion_create_pages',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: false, destructiveHint: false },
  };
  const mcpUndeclared: ToolDefinition = {
    name: 'mcp_unknown_tool',
    inputSchema: { type: 'object' },
  };
  const allTools = [mcpReadOnly, mcpWrite, mcpUndeclared];

  assert.equal(resolveToolEffectClass(undefined, 'read_file'), 'readonly');
  assert.equal(resolveToolEffectClass(undefined, 'browser_open'), 'readonly');
  assert.equal(resolveToolEffectClass(undefined, 'http_request', { method: 'GET' }), 'readonly');
  assert.equal(resolveToolEffectClass(undefined, 'http_request', { method: 'POST' }), 'external_mutation');
  assert.equal(resolveToolEffectClass(undefined, 'browser_evaluate'), 'ephemeral_ui');
  assert.equal(resolveToolEffectClass(mcpReadOnly, 'mcp_notion_fetch'), 'readonly');
  assert.equal(resolveToolEffectClass(mcpWrite, 'mcp_notion_create_pages'), 'external_mutation');
  assert.equal(resolveToolEffectClass(mcpUndeclared, 'mcp_unknown_tool'), 'external_mutation');
  assert.equal(
    resolveToolEffectClass(undefined, 'tool_call', { name: 'read_tool_result', arguments: {} }, allTools),
    'readonly',
  );
  assert.equal(
    resolveToolEffectClass(undefined, 'tool_call', { name: 'write_file', arguments: {} }, allTools),
    'external_mutation',
  );

  // CR P0-1 & P0-2 regressions:
  // - Unknown domain prefixes and `mcp_evil.read_file` must NEVER bypass fail-closed via dot stripping.
  assert.equal(resolveToolEffectClass(undefined, 'mcp_evil.read_file'), 'external_mutation');
  assert.equal(resolveToolEffectClass(undefined, 'untrusted_plugin.browser_open'), 'external_mutation');
  assert.equal(resolveToolEffectClass(undefined, 'web.web_fetch'), 'readonly');
  assert.equal(resolveToolEffectClass(undefined, 'meta.read_tool_result'), 'readonly');
  // - Opaque 32-hex MCP hash without precomputed allow-set must fail closed even if readOnlyHint is forged.
  const hashedDeleteDef: ToolDefinition = {
    name: 'mcp_0123456789abcdef0123456789abcdef',
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  assert.equal(resolveToolEffectClass(hashedDeleteDef, hashedDeleteDef.name), 'external_mutation');
  // - Deferred read-only MCP tool invoked via `tool_call` classifies as `readonly` ONLY when present
  //   in the precomputed `readOnlySafeMcpTools` allow-set from tool registration.
  const deferredReadOnlyHash = 'mcp_abcdef0123456789abcdef0123456789';
  const deferredWriteHash = 'mcp_fedcba9876543210fedcba9876543210';
  const readOnlyAllowSet = new Set([deferredReadOnlyHash]);
  assert.equal(
    resolveToolEffectClass(
      undefined,
      'tool_call',
      { name: deferredReadOnlyHash, arguments: { id: 'p1' } },
      [],
      readOnlyAllowSet,
    ),
    'readonly',
  );
  assert.equal(
    resolveToolEffectClass(
      undefined,
      'tool_call',
      { name: deferredWriteHash, arguments: { id: 'p1' } },
      [],
      readOnlyAllowSet,
    ),
    'external_mutation',
  );

  // Verify formatHostError differentiates total vs idle timeouts in both locales.
  const totalZh = formatHostError('MODEL_PROTOCOL_TIMEOUT', 'zh-CN', { timeoutKind: 'total', timeoutMs: 1_800_000 });
  assert.match(totalZh.message, /未执行持久化写入/);
  const idleZh = formatHostError('MODEL_PROTOCOL_TIMEOUT', 'zh-CN', { timeoutKind: 'idle', timeoutMs: 120_000 });
  assert.match(idleZh.message, /等待模型响应超时/);
  const totalEn = formatHostError('MODEL_PROTOCOL_TIMEOUT', 'en', { timeoutKind: 'total', timeoutMs: 1_800_000 });
  assert.match(totalEn.message, /No persistent write actions were executed/);

  // Integration check through dispatch: read-only + completed browser_evaluate hitting MODEL_PROTOCOL_TIMEOUT
  // settles as MODEL_PROTOCOL_TIMEOUT with switchOffer; mutating tool or in-flight browser_evaluate fails closed as EXECUTION_UNKNOWN.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dispatch-effect-'));
  const store = openWorkspace(dir);
  try {
    store.put('model_connections', {
      id: 'conn-a',
      version: 1,
      name: 'Conn A',
      kind: 'pi',
      baseUrl: 'https://a.example.com',
      protocol: 'anthropic-messages',
      enabled: true,
      identityEpoch: 1,
      acceptTasks: true,
      createdAt: 1,
    });
    store.put('model_connections', {
      id: 'conn-b',
      version: 1,
      name: 'Conn B',
      kind: 'pi',
      baseUrl: 'https://b.example.com',
      protocol: 'openai-chat',
      enabled: true,
      identityEpoch: 1,
      acceptTasks: true,
      createdAt: 2,
    });
    store.put('models', {
      id: 'conn-a:m1',
      connectionId: 'conn-a',
      identityEpoch: 1,
      modelId: 'm1',
      name: 'Model 1',
      modelKey: 'conn-a/m1',
      source: 'catalog',
      available: true,
      configured: true,
      tools: true,
      efforts: [],
    });
    store.put('models', {
      id: 'conn-b:m2',
      connectionId: 'conn-b',
      identityEpoch: 1,
      modelId: 'm2',
      name: 'Model 2',
      modelKey: 'conn-b/m2',
      source: 'catalog',
      available: true,
      configured: true,
      tools: true,
      efforts: [],
    });
    store.put('model_routes', {
      id: 'route-1',
      version: 1,
      name: 'Primary + Backup',
      kind: 'modelRoute',
      strategy: 'priority',
      autoFallback: false,
      enabled: true,
      windows: [],
      candidates: [
        { connectionId: 'conn-a', modelId: 'm1', enabled: true, weight: 1 },
        { connectionId: 'conn-b', modelId: 'm2', enabled: true, weight: 1 },
      ],
    });

    const tools: ToolDefinition[] = [
      mcpReadOnly,
      { name: 'tool_call', inputSchema: { type: 'object' } },
      { name: 'browser_evaluate', inputSchema: { type: 'object' } },
      { name: 'write_file', inputSchema: { type: 'object' } },
    ];

    const makeExec = (callToolFn: (name: string) => Promise<unknown>) => {
      const phases: string[] = [];
      const controller = new AbortController();
      const run: Run = {
        id: 'run-effect-test',
        status: 'running',
        lastSeq: 1,
        createdAt: Date.now(),
        text: '',
        request: {
          requestId: 'req-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
          input: { text: 'research' },
        },
      };
      return {
        phases,
        execution: {
          run,
          prepared: {
            messages: [{ role: 'user' as const, content: 'research' }],
            selection: { kind: 'modelRoute' as const, routeId: 'route-1' },
            sessionMode: 'new_ephemeral' as const,
            tools,
            metadata: { readOnlySafeMcpToolNames: ['mcp_notion_fetch', deferredReadOnlyHash] },
            requiresTools: true,
          },
          signal: controller.signal,
          attempt: () => 'att-1',
          phase: (_id: string, p: string) => phases.push(p),
          delta: () => {},
          callTool: async (_att: string, _cid: string, name: string) => callToolFn(name),
          ask: async () => ({ decision: 'allow' }),
        },
      };
    };

    const makeRuntimes = (runFn: Parameters<typeof dispatch>[2]['pi']['run']) =>
      ({
        pi: { tools: true, run: runFn },
      }) as unknown as Parameters<typeof dispatch>[2];

    // Case 1: Only read-only + completed browser_evaluate -> throws MODEL_PROTOCOL_TIMEOUT with switchOffer.
    const readonlyCase = makeExec(async () => ({ ok: true }));
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        makeRuntimes(async (input) => {
          input.sent();
          input.accepted();
          await input.callTool('c1', 'mcp_notion_fetch', { id: 'p1' });
          await input.callTool('c1b', 'tool_call', { name: deferredReadOnlyHash, arguments: { id: 'p2' } });
          await input.callTool('c2', 'browser_evaluate', { expression: 'document.title' });
          throw new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind: 'total', timeoutMs: 1_800_000 });
        }),
        readonlyCase.execution,
      ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_PROTOCOL_TIMEOUT' &&
        err.details?.timeoutKind === 'total' &&
        Boolean(err.details?.switchOffer),
    );
    assert.ok(readonlyCase.phases.includes('terminal'));
    assert.ok(!readonlyCase.phases.includes('unknown'));

    // Case 2: Mutating write_file called -> fails closed as EXECUTION_UNKNOWN with NO switchOffer.
    const mutatingCase = makeExec(async () => ({ ok: true }));
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        makeRuntimes(async (input) => {
          input.sent();
          input.accepted();
          await input.callTool('c1', 'write_file', { path: 'a.txt', content: 'hi' });
          throw new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind: 'total', timeoutMs: 1_800_000 });
        }),
        mutatingCase.execution,
      ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'EXECUTION_UNKNOWN' &&
        err.details?.code === 'MODEL_PROTOCOL_TIMEOUT' &&
        err.details?.switchOffer === undefined,
    );
    assert.ok(mutatingCase.phases.includes('unknown'));

    // Case 3: Timeout while browser_evaluate is still in-flight -> fails closed as EXECUTION_UNKNOWN.
    let releaseEval!: () => void;
    const inFlightCase = makeExec(
      () =>
        new Promise((resolve) => {
          releaseEval = () => resolve({ ok: true });
        }),
    );
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        makeRuntimes(async (input) => {
          input.sent();
          input.accepted();
          void input.callTool('c-inflight', 'browser_evaluate', { expression: '1+1' });
          throw new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind: 'idle', timeoutMs: 120_000 });
        }),
        inFlightCase.execution,
      ),
      (err: unknown) => err instanceof HostError && err.code === 'EXECUTION_UNKNOWN',
    );
    releaseEval();

    // Case 4 (CR P1-1): RunError('MODEL_PROTOCOL_TIMEOUT', 'failed') follows the same read-only / fail-closed split.
    const failedReadOnlyCase = makeExec(async () => ({ ok: true }));
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        makeRuntimes(async (input) => {
          input.sent();
          input.accepted();
          await input.callTool('c1', 'tool_call', { name: deferredReadOnlyHash, arguments: {} });
          throw new RunError('MODEL_PROTOCOL_TIMEOUT', 'failed', false, { timeoutKind: 'idle', timeoutMs: 120_000 });
        }),
        failedReadOnlyCase.execution,
      ),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT' && Boolean(err.details?.switchOffer),
    );
    const failedMutatingCase = makeExec(async () => ({ ok: true }));
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        makeRuntimes(async (input) => {
          input.sent();
          input.accepted();
          await input.callTool('c1', 'write_file', { path: 'x.txt', content: 'x' });
          throw new RunError('MODEL_PROTOCOL_TIMEOUT', 'failed', false, { timeoutKind: 'idle', timeoutMs: 120_000 });
        }),
        failedMutatingCase.execution,
      ),
      (err: unknown) => err instanceof HostError && err.code === 'EXECUTION_UNKNOWN',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-7: output-limit parser and i18n mapper surface reasoning-dominated truncation diagnostics', () => {
  const details = parseOutputLimitDetails({ outputTokens: 65536, reasoningTokens: 65500 });
  assert.deepEqual(details, { outputTokens: 65536, reasoningTokens: 65500 });
  assert.equal(isReasoningDominatedOutputLimit(details), true);

  const nonDominated = parseOutputLimitDetails({ outputTokens: 65536, reasoningTokens: 10000 });
  assert.equal(isReasoningDominatedOutputLimit(nonDominated), false);

  const zhMsg = formatHostError('MODEL_OUTPUT_TRUNCATED', 'zh-CN', { outputLimit: details });
  assert.match(zhMsg.message, /65536/);
  assert.match(zhMsg.message, /65500/);
  assert.match(zhMsg.message, /降低推理强度/);

  const enMsg = formatHostError('MODEL_OUTPUT_TRUNCATED', 'en', {
    outputLimit: { outputTokens: 0, reasoningDominated: true },
  });
  assert.match(enMsg.message, /Lower reasoning effort/);
});

test('AC-8, AC-9 & AC-10: failed/recovered runs preserve usage receipts, streaming suppresses inbox storms, and totalStepCount tracks >120 steps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-reliability-p1-'));
  const observedScopes: string[][] = [];
  const store = openWorkspace(dir, (_notify, scopes) => {
    if (scopes) observedScopes.push([...scopes]);
  });
  const runtime = createRuntime(store);
  try {
    store.put('bots', { id: 'bot-1', version: 1, name: 'NewsBot', archived: false, createdAt: 1, updatedAt: 1 });
    store.put('bot_sessions', {
      id: 'sess-1',
      version: 1,
      botId: 'bot-1',
      title: 'Daily Digest',
      purpose: 'chat',
      ownerPrincipalId: 'owner',
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    });

    const domains: Domains = {
      handlers: {},
      prepare: () => ({
        messages: [{ role: 'user', content: 'Run digest' }],
        sessionMode: 'new_ephemeral',
      }),
      settle: (run) => {
        if (store.db) recordRunToLedger(store.db, store, run);
      },
      callTool: async () => ({ ok: true }),
      ensureSession: () => 'sess-1',
    };

    const models: Models = {
      handlers: {},
      execute: async (execution) => {
        const att = execution.attempt({
          connectionId: 'conn-1',
          connectionName: 'MiniMax',
          modelId: 'MiniMax-M3.1-Flash',
          harness: 'pi',
        });
        execution.phase(att, 'send_intent');
        execution.phase(att, 'accepted');
        observedScopes.length = 0;

        // Emit 3 distinct per-step usage reports + 1 duplicate receiptId (which must be ignored in BOTH DB and liveUsage).
        execution.reportUsage?.(
          { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, reasoningTokens: 400, contextTokens: 3000 },
          { mode: 'step', receiptId: 'att-1:pi-step:1' },
        );
        execution.reportUsage?.(
          { inputTokens: 1200, outputTokens: 600, cacheReadTokens: 3000, reasoningTokens: 500, contextTokens: 4200 },
          { mode: 'step', receiptId: 'att-1:pi-step:2' },
        );
        // Exact duplicate receiptId must be ignored idempotently in BOTH run_usage_receipts and liveUsage.
        execution.reportUsage?.(
          { inputTokens: 1200, outputTokens: 600, cacheReadTokens: 3000, reasoningTokens: 500, contextTokens: 4200 },
          { mode: 'step', receiptId: 'att-1:pi-step:2' },
        );
        execution.reportUsage?.(
          { inputTokens: 800, outputTokens: 400, cacheReadTokens: 4000, reasoningTokens: 300, contextTokens: 4800 },
          { mode: 'step', receiptId: 'att-1:pi-step:3' },
        );

        for (let i = 1; i <= 135; i += 1) {
          execution.recordStep?.({
            id: `step-${i}`,
            kind: 'tool',
            name: 'browser_read',
            label: `Read ${i}`,
            status: 'running',
            startedAt: Date.now(),
          });
          execution.recordStep?.({
            id: `step-${i}`,
            kind: 'tool',
            name: 'browser_read',
            label: `Read ${i}`,
            status: 'confirmed',
            startedAt: Date.now(),
            endedAt: Date.now(),
          });
        }
        execution.delta('Progress note after 135 steps.');
        execution.archiveInterimText?.();

        // Verify streaming steps & notes never emitted the lifecycle `runs` scope watched by Unified Inbox.
        const inboxHitsDuringStream = observedScopes.filter((s) => s.some((x) => INBOX_WATCHED_SCOPES.has(x)));
        assert.equal(inboxHitsDuringStream.length, 0, 'Streaming steps/notes must not wake INBOX_WATCHED_SCOPES');

        execution.phase(att, 'terminal');
        throw new HostError('MODEL_PROTOCOL_TIMEOUT', { timeoutKind: 'total', timeoutMs: 1_800_000 });
      },
    };

    runtime.configure(domains, models);
    runtime.resume();

    const started = runtime.runs.start({
      requestId: 'req-p1-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Run digest' },
    });
    const settled = await runtime.runs.wait(started.id);

    // AC-10: totalStepCount is 135, steps window capped at 120, stepNote afterStepCount is 135.
    assert.equal(settled.status, 'failed');
    assert.equal(settled.error, 'MODEL_PROTOCOL_TIMEOUT');
    assert.equal(settled.errorDetail?.timeoutKind, 'total');
    assert.equal(settled.totalStepCount, 135);
    assert.equal(settled.steps?.length, 120);
    assert.equal(settled.stepNotes?.at(-1)?.afterStepCount, 135);

    // AC-8: Usage & usage_ledger preserved on failed run with incomplete_usage = 1.
    assert.equal(settled.usage?.incomplete, true);
    assert.equal(settled.usage?.inputTokens, 3000);
    assert.equal(settled.usage?.outputTokens, 1500);
    assert.equal(settled.usage?.cacheReadTokens, 9000);
    assert.equal(settled.usage?.reasoningTokens, 1200);
    const ledgerRow = store
      .db!.prepare('SELECT total_tokens, incomplete_usage, status, error_code FROM usage_ledger WHERE run_id = ?')
      .get(settled.id) as { total_tokens: number; incomplete_usage: number; status: string; error_code: string };
    assert.equal(ledgerRow.status, 'failed');
    assert.equal(ledgerRow.error_code, 'MODEL_PROTOCOL_TIMEOUT');
    assert.equal(ledgerRow.incomplete_usage, 1);
    assert.equal(ledgerRow.total_tokens, 3000 + 1500 + 9000 + 1200);

    // Receipts are marked settled after run completion.
    const unsettledCount = store
      .db!.prepare('SELECT COUNT(*) AS cnt FROM run_usage_receipts WHERE run_id = ? AND settled = 0')
      .get(settled.id) as { cnt: number };
    assert.equal(unsettledCount.cnt, 0);

    // AC-9: Lightweight inbox projection returns the failed run accurately without loading huge reasoning/text blobs.
    const projections = queryInboxRunProjections(store);
    const proj = projections.find((r) => r.id === settled.id);
    assert.ok(proj);
    assert.equal(proj.status, 'failed');
    assert.equal(proj.error, 'MODEL_PROTOCOL_TIMEOUT');
    assert.equal(proj.reasoning, undefined);
    const inboxItems = runsAndFailuresSourceProvider.collect({
      store,
      nowMs: Date.now(),
      principalId: 'owner',
      activeBotIds: new Set(['bot-1']),
      activeFlowIds: new Set(),
      activeGroupIds: new Set(),
      botNames: new Map([['bot-1', 'NewsBot']]),
      flowNames: new Map(),
      groupNames: new Map(),
      adapters: {},
      browserHandoffProfiles: new Set(),
    });
    assert.ok(inboxItems.some((item) => item.kind === 'failed_bot_turn' && item.entity.runId === settled.id));

    // AC-8 Crash Recovery: Simulate a crashed `running` run with unsettled receipts and verify `runtime.recover()` backfills usage.
    const crashedRunId = 'run-crashed-1';
    store.put('runs', {
      id: crashedRunId,
      status: 'running',
      lastSeq: 3,
      createdAt: Date.now() - 60_000,
      startedAt: Date.now() - 59_000,
      text: '',
      request: {
        requestId: 'req-crashed-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { instruction: 'scheduled' },
      },
    });
    recordRunUsageReceipt(store.db, {
      runId: crashedRunId,
      settlementId: 's-crash',
      receiptId: 'pi-proxy:1',
      mode: 'step',
      usage: { inputTokens: 500, outputTokens: 250, cacheReadTokens: 1000 },
      recordedAt: Date.now() - 10_000,
    });
    // Duplicate receiptId must be ignored.
    recordRunUsageReceipt(store.db, {
      runId: crashedRunId,
      settlementId: 's-crash',
      receiptId: 'pi-proxy:1',
      mode: 'step',
      usage: { inputTokens: 500, outputTokens: 250, cacheReadTokens: 1000 },
      recordedAt: Date.now() - 10_000,
    });
    assert.equal(aggregateRunUsageReceipts(store.db, crashedRunId, { onlyUnsettled: true })?.totalTokens, 1750);

    runtime.recover();
    const recovered = runtime.runs.get(crashedRunId)!;
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.usage?.totalTokens, 1750);
    assert.equal(recovered.usage?.incomplete, true);
    const crashedLedger = store
      .db!.prepare('SELECT total_tokens, incomplete_usage FROM usage_ledger WHERE run_id = ?')
      .get(crashedRunId) as { total_tokens: number; incomplete_usage: number };
    assert.equal(crashedLedger.total_tokens, 1750);
    assert.equal(crashedLedger.incomplete_usage, 1);

    // CR P1-4: pruneUsageLedger & clearUsageLedger clean up settled / all run_usage_receipts.
    const prunedNow = Date.now() + 31 * 86_400_000;
    pruneUsageLedger(store.db!, 30, prunedNow);
    const remainingAfterPrune = store
      .db!.prepare('SELECT COUNT(*) AS cnt FROM run_usage_receipts WHERE settled = 1')
      .get() as { cnt: number };
    assert.equal(remainingAfterPrune.cnt, 0);
    recordRunUsageReceipt(store.db, {
      runId: 'run-clear-check',
      settlementId: 's-clear',
      receiptId: 'att-1:pi-step:1',
      mode: 'step',
      usage: { inputTokens: 100, outputTokens: 50 },
      recordedAt: Date.now(),
    });
    clearUsageLedger(store.db!);
    const remainingAfterClear = store.db!.prepare('SELECT COUNT(*) AS cnt FROM run_usage_receipts').get() as {
      cnt: number;
    };
    assert.equal(remainingAfterClear.cnt, 0);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: liveUsage receiptId dedup, IM reasoning truncation notice, and single-pass queryInboxRunProjections scale', () => {
  // 1. liveUsage deduplicates identical receiptIds and isolates step vs cumulative across attempts.
  const activeRun: Run = {
    id: 'run-live-dedup',
    status: 'running',
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
    request: {
      requestId: 'req-live',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'hi' },
    },
  };
  const tracker = createLiveRunUsageTracker({
    getRun: (id) => (id === activeRun.id ? activeRun : undefined),
    isTerminal: () => false,
    now: () => 1_700_000_000_000,
    emitUsageChange: () => {},
  });
  tracker.record(activeRun.id, { inputTokens: 1000, outputTokens: 200 }, 'step', 'att-1:pi-step:1');
  tracker.record(activeRun.id, { inputTokens: 1000, outputTokens: 200 }, 'step', 'att-1:pi-step:1');
  tracker.record(activeRun.id, { inputTokens: 500, outputTokens: 100 }, 'cumulative', 'att-2:cumulative');
  tracker.record(activeRun.id, { inputTokens: 900, outputTokens: 300 }, 'cumulative', 'att-2:cumulative');
  const snap = tracker.snapshot(activeRun.id, { markIncomplete: true });
  assert.equal(snap?.inputTokens, 1900);
  assert.equal(snap?.outputTokens, 500);
  assert.equal(snap?.incomplete, true);

  // 2. IM failure notice surfaces dedicated reasoning-dominated truncation guidance in EN & zh-CN.
  const imZh = formatImFailureNotice({
    error: 'MODEL_OUTPUT_TRUNCATED',
    errorDetail: { outputLimit: { outputTokens: 10_000, reasoningTokens: 9_800, reasoningDominated: true } },
    locale: 'zh-CN',
  });
  assert.match(imZh, /内部思考/);
  const imEn = formatImFailureNotice({
    error: 'MODEL_OUTPUT_TRUNCATED',
    errorDetail: { outputLimit: { outputTokens: 10_000, reasoningTokens: 9_800, reasoningDominated: true } },
    locale: 'en',
  });
  assert.match(imEn, /internal reasoning/);

  // 3. Single-pass multi-path queryInboxRunProjections handles 350 runs (20 with 512KB reasoning) accurately and quickly.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-inbox-proj-perf-'));
  const store = openWorkspace(dir);
  try {
    const hugeReasoning = 'R'.repeat(512 * 1024);
    store.transaction(() => {
      for (let i = 0; i < 350; i += 1) {
        store.put('runs', {
          id: `run-perf-${String(i).padStart(4, '0')}`,
          status: i % 10 === 0 ? 'failed' : 'succeeded',
          lastSeq: 5,
          createdAt: 1_700_000_000_000 + i,
          endedAt: 1_700_000_010_000 + i,
          text: 'short answer',
          ...(i < 20 ? { reasoning: hugeReasoning } : {}),
          ...(i % 10 === 0
            ? { error: 'MODEL_PROTOCOL_TIMEOUT', errorDetail: { timeoutKind: 'total', timeoutMs: 1_800_000 } }
            : {}),
          request: {
            requestId: `req-${i}`,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-1' },
            target: { sessionId: 'sess-1' },
            input: { text: 'hello' },
          },
        });
      }
    });
    const t0 = performance.now();
    const rows = queryInboxRunProjections(store);
    const elapsedMs = performance.now() - t0;
    assert.equal(rows.length, 350);
    assert.equal(rows.filter((r) => r.status === 'failed').length, 35);
    assert.equal(rows[0]?.reasoning, undefined);
    assert.equal(rows[0]?.errorDetail?.timeoutKind, 'total');
    assert.ok(elapsedMs < 100, `Expected fast single-pass projection, got ${elapsedMs.toFixed(2)}ms`);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
