import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Run } from '../../shared/host';
import { piProxy } from '../models/pi-proxy';
import { TABLE, writeQuota } from '../models/routes';
import type { Connection, Model } from '../models/types';
import { openWorkspace } from '../storage/sqlite';
import { computeQuotaPaceRemaining, queryUsageDashboard } from './analytics';
import { createUsageService } from './index';
import { backfillLegacyRuns, localDayKey, recordRunToLedger } from './ledger';
import { computeCodexTurnDelta, normalizeAnthropicUsage, normalizeOpenAiUsage, parseCodexCounter } from './normalize';
import { classifyBillingKind, estimateRunCost, loadCachedPricingCatalog, resolveModelTariff } from './pricing';

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'tidehand-usage-test-'));
}

test('normalizes OpenAI and Anthropic usage without double-counting cached or reasoning tokens', () => {
  const openAi = normalizeOpenAiUsage({
    prompt_tokens: 10_000,
    completion_tokens: 1_500,
    prompt_tokens_details: { cached_tokens: 7_000 },
    completion_tokens_details: { reasoning_tokens: 500 },
    total_tokens: 11_500,
  });
  assert.ok(openAi);
  assert.equal(openAi.inputTokens, 3_000);
  assert.equal(openAi.cacheReadTokens, 7_000);
  assert.equal(openAi.outputTokens, 1_000);
  assert.equal(openAi.reasoningTokens, 500);
  assert.equal(openAi.totalTokens, 11_500);

  const anthropic = normalizeAnthropicUsage(
    {
      input_tokens: 2_000,
      output_tokens: 800,
      cache_read_input_tokens: 6_000,
      cache_creation_input_tokens: 1_200,
    },
    0.042,
  );
  assert.ok(anthropic);
  assert.equal(anthropic.inputTokens, 2_000);
  assert.equal(anthropic.cacheReadTokens, 6_000);
  assert.equal(anthropic.cacheWriteTokens, 1_200);
  assert.equal(anthropic.outputTokens, 800);
  assert.equal(anthropic.totalTokens, 10_000);
  assert.equal(anthropic.reportedCostUsd, 0.042);
});

test('piProxy captures streaming usage from OpenAI Chat SSE (with 400 fallback) and Anthropic Messages SSE', async () => {
  let rejectStreamOptions = true;
  let sawIncludeUsage = false;
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      if (req.url === '/v1/chat/completions') {
        if (body.stream_options) sawIncludeUsage = true;
        if (rejectStreamOptions && body.stream_options) {
          rejectStreamOptions = false;
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unsupported stream_options' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
        res.write(
          'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":300,"prompt_tokens_details":{"cached_tokens":400},"completion_tokens_details":{"reasoning_tokens":100}}}\n\n',
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      if (req.url === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500,"cache_read_input_tokens":1500,"cache_creation_input_tokens":200}}}\n\n',
        );
        res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":250}}\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  try {
    // 1. OpenAI Chat SSE with automatic 400 retry fallback
    const oaConnection: Connection = {
      id: 'conn-oa',
      version: 1,
      name: 'Local OpenAI',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const oaProxy = await piProxy({
      connection: oaConnection,
      modelId: 'gpt-5',
      credentials: {},
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        return null;
      },
      async ask() {
        return {};
      },
    });
    try {
      const resp = await fetch(`${oaProxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await resp.text();
      assert.equal(resp.status, 200);
      assert.equal(sawIncludeUsage, true);
      const usage = oaProxy.usage();
      assert.ok(usage);
      assert.equal(usage.inputTokens, 800);
      assert.equal(usage.cacheReadTokens, 400);
      assert.equal(usage.outputTokens, 200);
      assert.equal(usage.reasoningTokens, 100);
      assert.equal(usage.totalTokens, 1500);
    } finally {
      oaProxy.close();
    }

    // 2. Anthropic Messages SSE
    const anConnection: Connection = {
      id: 'conn-an',
      version: 1,
      name: 'Anthropic Proxy',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      protocol: 'anthropic-messages',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const anProxy = await piProxy({
      connection: anConnection,
      modelId: 'claude-sonnet-5',
      credentials: {},
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        return null;
      },
      async ask() {
        return {};
      },
    });
    try {
      const resp = await fetch(`${anProxy.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-5', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      await resp.text();
      assert.equal(resp.status, 200);
      const usage = anProxy.usage();
      assert.ok(usage);
      assert.equal(usage.inputTokens, 500);
      assert.equal(usage.cacheReadTokens, 1500);
      assert.equal(usage.cacheWriteTokens, 200);
      assert.equal(usage.outputTokens, 250);
      assert.equal(usage.totalTokens, 2450);
    } finally {
      anProxy.close();
    }
  } finally {
    upstream.close();
  }
});

test('Codex monotonic checkpoint prevents double-counting across resumed multi-turn threads', () => {
  const root = tempRoot();
  const store = openWorkspace(root);
  try {
    const conn: Connection = {
      id: 'conn-codex',
      version: 1,
      name: 'Codex Personal',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'subscription',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, conn);

    const makeCodexRun = (
      id: string,
      totalIn: number,
      totalOut: number,
      lastIn: number,
      lastOut: number,
      resumed: boolean,
    ): Run => {
      const total = parseCodexCounter({ inputTokens: totalIn, cachedInputTokens: 0, outputTokens: totalOut });
      const last = parseCodexCounter({ inputTokens: lastIn, cachedInputTokens: 0, outputTokens: lastOut });
      const preview = computeCodexTurnDelta({ total, last, resumedWithoutCheckpoint: resumed });
      return {
        id,
        request: {
          requestId: `req-${id}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
        },
        status: 'succeeded',
        lastSeq: 2,
        createdAt: Date.now() - 1000,
        startedAt: Date.now() - 900,
        endedAt: Date.now(),
        text: 'ok',
        actualModel: { connectionId: conn.id, connectionName: conn.name, modelId: 'gpt-5.3-codex', harness: 'codex' },
        usage: preview.usage,
        result: {
          usageMeta: {
            codexCounterKey: `codex:${conn.id}:thread-abc`,
            codexTotal: total,
            codexLast: last,
            codexResumed: resumed,
          },
        },
      };
    };

    recordRunToLedger(store.db!, store, makeCodexRun('run-1', 1000, 200, 1000, 200, false));
    recordRunToLedger(store.db!, store, makeCodexRun('run-2', 2600, 500, 1600, 300, true));
    recordRunToLedger(store.db!, store, makeCodexRun('run-3', 4000, 900, 1400, 400, true));

    const dashboard = queryUsageDashboard(store.db!, store, { range: '30d' });
    assert.equal(dashboard.totals.runCount, 3);
    // Strict incremental sum equals cumulative total (4000 + 900 = 4900), NOT 1200 + 3100 + 4900!
    assert.equal(dashboard.totals.inputTokens, 4000);
    assert.equal(dashboard.totals.outputTokens, 900);
    assert.equal(dashboard.totals.totalTokens, 4900);
    // Subscription usage never contaminates API estimated spend.
    assert.equal(dashboard.totals.apiCostUsd, 0);
    assert.ok(dashboard.totals.subscriptionValueUsd > 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('4-layer pricing precedence separates API, subscription, local, and unpriced runs accurately', () => {
  const root = tempRoot();
  mkdirSync(join(root, 'cache'), { recursive: true });
  writeFileSync(
    join(root, 'cache', 'pricing-catalog.json'),
    JSON.stringify({
      customvendor: {
        models: {
          'cached-model-1': { cost: { input: 2, output: 8, cache_read: 0.2 } },
        },
      },
    }),
  );
  const store = openWorkspace(root);
  try {
    const cachedCatalog = loadCachedPricingCatalog(root);
    const apiConn: Connection = {
      id: 'c-api',
      version: 1,
      name: 'OpenRouter',
      kind: 'pi',
      presetId: 'openrouter',
      authMode: 'api-key',
      baseUrl: 'https://openrouter.ai/api/v1',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const localConn: Connection = {
      id: 'c-local',
      version: 1,
      name: 'Ollama',
      kind: 'pi',
      presetId: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const subConn: Connection = {
      id: 'c-sub',
      version: 1,
      name: 'Codex Sub',
      kind: 'codex',
      authMode: 'subscription',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, apiConn);
    store.put(TABLE.connection, localConn);
    store.put(TABLE.connection, subConn);
    store.put<Model>(TABLE.model, {
      id: 'c-api:custom-override',
      connectionId: 'c-api',
      identityEpoch: 1,
      modelId: 'custom-override',
      modelKey: 'openrouter/custom-override',
      name: 'Custom',
      source: 'manual',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      price: { input: 10, output: 30, cacheRead: 1, currency: 'USD' },
    });

    assert.equal(classifyBillingKind(apiConn), 'api');
    assert.equal(classifyBillingKind(localConn), 'local');
    assert.equal(classifyBillingKind(subConn), 'subscription');

    // Layer 1: user override beats reported cost
    const overrideTariff = resolveModelTariff({
      store,
      connection: apiConn,
      modelId: 'custom-override',
      cachedCatalog,
    });
    const overrideCost = estimateRunCost({
      billingKind: 'api',
      modelId: 'custom-override',
      tariff: overrideTariff,
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        totalTokens: 3_000_000,
        reportedCostUsd: 1,
      },
    });
    assert.equal(overrideCost.costKind, 'actual_estimate');
    assert.equal(overrideCost.pricingSource, 'user_override');
    assert.equal(overrideCost.costUsd, 41);

    // Layer 2: reported cost when no user override
    const reportedCost = estimateRunCost({
      billingKind: 'api',
      modelId: 'unknown-api-model',
      tariff: undefined,
      usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, reportedCostUsd: 0.123 },
    });
    assert.equal(reportedCost.costKind, 'actual_estimate');
    assert.equal(reportedCost.pricingSource, 'reported');
    assert.equal(reportedCost.costUsd, 0.123);

    // Layer 3: cached catalog (models.dev snapshot)
    const cachedTariff = resolveModelTariff({ store, connection: apiConn, modelId: 'cached-model-1', cachedCatalog });
    const cachedCost = estimateRunCost({
      billingKind: 'api',
      modelId: 'cached-model-1',
      tariff: cachedTariff,
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000 },
    });
    assert.equal(cachedCost.pricingSource, 'catalog_cached');
    assert.equal(cachedCost.costUsd, 6);

    // Local endpoint is free ($0)
    const localCost = estimateRunCost({
      billingKind: 'local',
      modelId: 'llama-3.3',
      usage: { inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 },
    });
    assert.equal(localCost.costKind, 'free');
    assert.equal(localCost.costUsd, 0);

    // Unpriced custom model never fabricates $0
    const unpriced = estimateRunCost({
      billingKind: 'api',
      modelId: 'totally-unpriced-private-model',
      tariff: undefined,
      usage: { inputTokens: 5_000, outputTokens: 1_000, totalTokens: 6_000 },
    });
    assert.equal(unpriced.costKind, 'unpriced');
    assert.equal(unpriced.costUsd, null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('backfills legacy runs, computes quota pace marker, and aggregates 10,000 ledger rows under 150ms', () => {
  const root = tempRoot();
  const store = openWorkspace(root);
  try {
    const now = Date.now();
    const codexConn: Connection = {
      id: 'codex-1',
      version: 1,
      name: 'Codex Pro',
      kind: 'codex',
      enabled: true,
      identityEpoch: 1,
      authMode: 'subscription',
      accountLabel: 'dev@example.com',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, codexConn);
    writeQuota(store, codexConn, {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 72, minutes: 300, resetsAt: now + 150 * 60_000 }],
    });
    assert.equal(computeQuotaPaceRemaining(300, now + 150 * 60_000, now), 50);

    // Insert a legacy run before backfill
    store.put<Run>('runs', {
      id: 'legacy-run-1',
      request: {
        requestId: 'req-legacy',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'task-1' },
        target: { flowId: 'task-1' },
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: now - 5_000,
      startedAt: now - 4_500,
      endedAt: now - 1_000,
      text: 'done',
      actualModel: { connectionId: 'codex-1', connectionName: 'Codex Pro', modelId: 'gpt-5.3-codex', harness: 'codex' },
      usage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
    });

    const backfilled = backfillLegacyRuns(store.db!, store);
    assert.equal(backfilled, 1);
    assert.equal(backfillLegacyRuns(store.db!, store), 0); // idempotent second call

    // Bulk insert 10,000 synthetic rows for performance benchmark
    const insert = store.db!.prepare(
      `INSERT INTO usage_ledger (
        run_id, device_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        session_id, trigger_kind, parent_run_id, status, error_code,
        connection_id, connection_name, provider_key, harness, model_id,
        route_id, route_name, routing_reason, dispatch_decision, fallback_reason, attempt_count,
        billing_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        total_tokens, incomplete_usage, cost_kind, cost_usd, cost_currency, pricing_source,
        queued_ms, ttft_ms, duration_ms, generation_ms, tool_calls, tool_errors, child_runs, backfilled
      ) VALUES (?, 'local', ?, ?, ?, ?, ?, NULL, ?, NULL, 'succeeded', NULL,
        'c1', 'OpenRouter', 'openrouter', 'pi', ?, NULL, NULL, NULL, 'initial', NULL, 1,
        'api', 800, 200, 1000, 0, 0, 2000, 0, 'actual_estimate', 0.004, 'USD', 'catalog_bundled',
        50, 420, 1800, 1380, 1, 0, 0, 0)`,
    );
    store.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        const ts = now - (i % 60) * 86_400_000;
        const day = localDayKey(ts);
        insert.run(
          `bench-${i}`,
          ts,
          day,
          i % 3 === 0 ? 'flow' : 'bot',
          i % 3 === 0 ? 'task-1' : 'bot-1',
          i % 3 === 0 ? 'Weekly Brief' : 'Harbor',
          i % 3 === 0 ? 'schedule' : 'bot_message',
          i % 2 === 0 ? 'claude-sonnet-5' : 'gpt-5',
        );
      }
    });

    const service = createUsageService(store);
    const t0 = performance.now();
    const dto = service.handlers['usage.dashboard']({ range: '30d', metric: 'tokens', groupBy: 'model' }) as ReturnType<
      typeof queryUsageDashboard
    >;
    const elapsedMs = performance.now() - t0;

    assert.ok(dto.totals.runCount > 4_000);
    assert.ok(dto.quotas.length === 1 && dto.quotas[0]!.windows[0]!.paceRemainingPercent === 50);
    assert.ok(dto.breakdowns.model.length >= 2);
    assert.ok(dto.series.points.length === 30);
    assert.ok(elapsedMs < 250, `Expected 10k ledger query < 250ms, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supports 24h hourly bucketing, 7d range buckets, drill-down filters, failed-only runs, and cache savings', () => {
  const root = tempRoot();
  const store = openWorkspace(root);
  try {
    const today = new Date();
    today.setHours(10, 15, 0, 0);
    const ts10 = today.getTime();
    const today14 = new Date(today.getTime());
    today14.setHours(14, 30, 0, 0);
    const ts14 = today14.getTime();
    const dayKey = localDayKey(ts10);

    const insert = store.db!.prepare(
      `INSERT INTO usage_ledger (
        run_id, device_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        session_id, trigger_kind, parent_run_id, status, error_code,
        connection_id, connection_name, provider_key, harness, model_id,
        route_id, route_name, routing_reason, dispatch_decision, fallback_reason, attempt_count,
        billing_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        total_tokens, incomplete_usage, cost_kind, cost_usd, cost_currency, pricing_source,
        queued_ms, ttft_ms, duration_ms, generation_ms, tool_calls, tool_errors, child_runs, backfilled
      ) VALUES (?, 'local', ?, ?, ?, ?, ?, NULL, 'bot_message', NULL, ?, NULL,
        ?, ?, ?, ?, ?, NULL, NULL, NULL, 'initial', NULL, 1,
        'api', ?, ?, ?, 0, 0, ?, 0, 'actual_estimate', ?, 'USD', 'catalog_bundled',
        20, 400, 1500, 1100, 0, 0, 0, 0)`,
    );

    insert.run(
      'r-hour-10',
      ts10,
      dayKey,
      'bot',
      'bot-a',
      'Harbor',
      'succeeded',
      'c-or',
      'OpenRouter',
      'openrouter',
      'pi',
      'claude-sonnet-4-5',
      100_000,
      20_000,
      500_000,
      620_000,
      0.75,
    );
    insert.run(
      'r-hour-14',
      ts14,
      dayKey,
      'bot',
      'bot-b',
      'Quill',
      'failed',
      'c-ds',
      'DeepSeek',
      'deepseek',
      'pi',
      'deepseek-chat',
      50_000,
      10_000,
      0,
      60_000,
      0.02,
    );

    const service = createUsageService(store);

    // 1. Single-day `today` range yields 24 hourly buckets populated at local hours 10 & 14.
    const hourlyDto = service.handlers['usage.dashboard']({
      range: 'today',
      metric: 'tokens',
      groupBy: 'model',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(hourlyDto.bucketKind, 'hour');
    assert.equal(hourlyDto.series.points.length, 24);
    assert.equal(hourlyDto.series.points[10]!.totalTokens, 620_000);
    assert.equal(hourlyDto.series.points[14]!.totalTokens, 60_000);
    // Conservative cache savings estimate (> $0 for 500K cached claude-sonnet-4-5 tokens)
    assert.ok(typeof hourlyDto.totals.cacheSavingsUsd === 'number' && hourlyDto.totals.cacheSavingsUsd > 1);

    // 2. `7d` range yields exactly 7 daily buckets.
    const sevenDayDto = service.handlers['usage.dashboard']({
      range: '7d',
      metric: 'tokens',
      groupBy: 'model',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(sevenDayDto.bucketKind, 'day');
    assert.equal(sevenDayDto.series.points.length, 7);

    // 3. Row drill-down filters (`modelId`, `providerKey`) narrow totals and runs accurately.
    const modelFiltered = service.handlers['usage.dashboard']({
      range: 'today',
      modelId: 'deepseek-chat',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(modelFiltered.totals.runCount, 1);
    assert.equal(modelFiltered.runs.items[0]!.runId, 'r-hour-14');

    const providerFiltered = service.handlers['usage.dashboard']({
      range: 'today',
      providerKey: 'openrouter',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(providerFiltered.totals.runCount, 1);
    assert.equal(providerFiltered.runs.items[0]!.runId, 'r-hour-10');

    // 4. `statusFilter: 'failed'` narrows runs list without mutating totals.runCount.
    const failedOnly = service.handlers['usage.dashboard']({
      range: 'today',
      statusFilter: 'failed',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(failedOnly.totals.runCount, 2);
    assert.equal(failedOnly.runs.total, 1);
    assert.equal(failedOnly.runs.items.length, 1);
    assert.equal(failedOnly.runs.items[0]!.runId, 'r-hour-14');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('CR regressions: providerKey + tools SQL join, full availableHarnesses, free-model cache savings, account-wide budgetStatus, and range-scoped legend', async () => {
  const root = tempRoot();
  const store = openWorkspace(root);
  try {
    const now = Date.now();
    const today = localDayKey(now);
    const yesterday = localDayKey(now - 86_400_000);

    // Seed a run with tool steps so buildToolBreakdown executes the JOIN with `u.` alias.
    store.put<Run>('runs', {
      id: 'r-tool-1',
      request: {
        requestId: 'req-tool-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-a' },
        target: { sessionId: 'sess-1' },
      },
      status: 'succeeded',
      lastSeq: 2,
      createdAt: now - 5_000,
      startedAt: now - 4_000,
      endedAt: now - 1_000,
      text: 'ok',
      steps: [
        {
          id: 'step-1',
          kind: 'tool',
          name: 'read_file',
          label: 'Read file',
          status: 'confirmed',
          startedAt: now - 3_000,
          endedAt: now - 2_800,
        },
      ],
    });

    const insert = store.db!.prepare(
      `INSERT INTO usage_ledger (
        run_id, device_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
        session_id, trigger_kind, parent_run_id, status, error_code,
        connection_id, connection_name, provider_key, harness, model_id,
        route_id, route_name, routing_reason, dispatch_decision, fallback_reason, attempt_count,
        billing_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
        total_tokens, incomplete_usage, cost_kind, cost_usd, cost_currency, pricing_source,
        queued_ms, ttft_ms, duration_ms, generation_ms, tool_calls, tool_errors, child_runs, backfilled
      ) VALUES (?, 'local', ?, ?, 'bot', 'bot-a', 'Harbor', NULL, 'bot_message', NULL, 'succeeded', NULL,
        ?, ?, ?, ?, ?, NULL, NULL, NULL, 'initial', NULL, 1,
        ?, 100000, 20000, ?, 0, 0, ?, 0, ?, ?, 'USD', 'catalog_bundled',
        20, 400, 1500, 1100, ?, 0, 0, 0)`,
    );

    // Run 1: Today, OpenRouter (pi), tool_calls=1, high API spend ($5) exceeding $4 daily budget
    insert.run(
      'r-tool-1',
      now - 1_000,
      today,
      'c-or',
      'OpenRouter',
      'openrouter',
      'pi',
      'claude-sonnet-4-5',
      'api',
      0,
      120_000,
      'actual_estimate',
      5.0,
      1,
    );
    // Run 2: Today, local Ollama free run with cached tokens that match a cloud model ID (must NOT produce fake $ savings)
    insert.run(
      'r-free-local',
      now - 500,
      today,
      'c-ollama',
      'Ollama',
      'ollama',
      'pi',
      'claude-sonnet-4-5',
      'local',
      200_000,
      320_000,
      'free',
      0,
      0,
    );
    // Run 3: Yesterday, Codex harness (different harness & day to test availableHarnesses & range-scoped legend)
    insert.run(
      'r-codex-prev',
      now - 86_400_000,
      yesterday,
      'c-codex',
      'Codex',
      'openai',
      'codex',
      'gpt-5.3-codex',
      'subscription',
      0,
      120_000,
      'subscription_value',
      0.5,
      0,
    );

    store.put('settings', {
      id: 'usage_preferences_v1',
      currency: 'USD',
      retentionDays: 0,
      dailyBudgetUsd: 4,
      monthlyBudgetUsd: 100,
    });

    const service = createUsageService(store);

    // P0-2: providerKey filter + tool_calls > 0 must succeed without SQL syntax error, including export
    const providerDto = service.handlers['usage.dashboard']({
      range: 'today',
      providerKey: 'openrouter',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(providerDto.totals.runCount, 1);
    assert.equal(providerDto.breakdowns.tools.length, 1);
    assert.equal(providerDto.breakdowns.tools[0]!.label, 'read_file');

    const exported = (await service.handlers['usage.export']({
      format: 'json',
      range: 'today',
      providerKey: 'openrouter',
    })) as { rows: number };
    assert.equal(exported.rows, 1);

    // P0-3: filtering by harness keeps full availableHarnesses so user can switch back to All engines
    const harnessDto = service.handlers['usage.dashboard']({
      range: '30d',
      harness: 'codex',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.deepEqual(harnessDto.availableHarnesses, ['codex', 'pi']);

    // P1-1: local free run with cache_read_tokens does NOT emit bogus cacheSavingsUsd
    const localDto = service.handlers['usage.dashboard']({
      range: 'today',
      providerKey: 'ollama',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.equal(localDto.totals.cacheSavingsUsd, null);

    // P1-2: account-wide budgetStatus stays exceeded ($5 / $4) even when drilling into a $0 local provider
    assert.equal(localDto.budgetStatus.dailySpentUsd, 5);
    assert.equal(localDto.budgetStatus.dailyState, 'exceeded');

    // P1-3: today's series.legend scopes strictly to active range (does not include yesterday's gpt-5.3-codex)
    const todayDto = service.handlers['usage.dashboard']({
      range: 'today',
      groupBy: 'model',
    }) as ReturnType<typeof queryUsageDashboard>;
    assert.deepEqual(
      todayDto.series.legend.map((l) => l.label),
      ['claude-sonnet-4-5'],
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
