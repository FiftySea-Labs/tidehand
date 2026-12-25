import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import {
  createManualBackup,
  listMigrationBackups,
  pruneOldBackups,
  restoreFromBackup,
  snapshotBeforeMigration,
} from '../storage/backup';
import { createRuntime } from '../runtime/runs';
import { createDomains } from '../domains';
import { isSensitiveWorkspacePath } from '../domains/turn-changes';
import { parseTideHandDeepLink } from './deep-link';
import { readSystemReducedMotion } from './reduced-motion';
import { trustSystemCertificates } from './system-certificates';
import { createDiagnosticsService } from '../diagnostics';
import { buildDiagnosticBundle } from '../diagnostics/bundle';
import { createTraceRecorder } from '../diagnostics/trace';
import { createUsageService } from '../usage';
import { syncModelsDevPricingCatalog } from '../usage/catalog-sync';
import { estimateRunCost, longContextMultipliers } from '../usage/pricing';
import {
  parseKimiCodeUsage,
  parseOpenCodeGoUsage,
  parseOpenRouterCredits,
  readExternalConnectionQuota,
  supportsConnectionQuota,
} from '../models/quota-providers';
import type { Data, Models } from '../../shared/host';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Batch 1 — Track A: P0 hardening (deep links, sensitive paths, system CA, reduced motion)', () => {
  it('parses valid tidehand:// deep links and rejects unsafe or unknown routes', () => {
    assert.deepEqual(parseTideHandDeepLink('tidehand://pair?v=1&token=abc'), {
      kind: 'pair',
      uri: 'tidehand://pair?v=1&token=abc',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://bots/bot-123'), {
      kind: 'navigate',
      path: 'bots/bot-123',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://flows/task-9'), {
      kind: 'navigate',
      path: 'flows/task-9',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://settings/usage'), {
      kind: 'navigate',
      path: 'settings/usage',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://host/mac-1/attention/att-7'), {
      kind: 'host_navigate',
      hostId: 'mac-1',
      path: 'inbox',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://host/mac-1/runs/run-9'), {
      kind: 'host_navigate',
      hostId: 'mac-1',
      path: 'runs/run-9',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://attention'), {
      kind: 'navigate',
      path: 'inbox',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://settings/voice'), {
      kind: 'navigate',
      path: 'settings/voice',
    });
    assert.equal(parseTideHandDeepLink('https://example.com/pair'), null);
    assert.equal(parseTideHandDeepLink('tidehand://unknown/foo'), null);
    assert.equal(parseTideHandDeepLink('tidehand://host/..%2Fetc/attention/1'), null);
  });

  it('blocks expanded credential directories and secret files in isSensitiveWorkspacePath', () => {
    for (const sensitive of [
      '.ssh/id_rsa',
      'nested/.aws/credentials',
      '.kube/config',
      '.docker/config.json',
      '.gnupg/secring.gpg',
      '.npmrc',
      '.claude/settings.json',
      '.codex/auth.json',
      '.cursor/mcp.json',
      'config/service-account-prod.json',
      'application_default_credentials.json',
      'deploy/secrets.yaml',
      '.env.production',
    ]) {
      assert.equal(isSensitiveWorkspacePath(sensitive), true, `Expected ${sensitive} to be blocked`);
    }
    for (const safe of ['src/index.ts', 'README.md', 'docs/aws-guide.md', 'config/settings.json']) {
      assert.equal(isSensitiveWorkspacePath(safe), false, `Expected ${safe} to be allowed`);
    }
  });

  it('merges OS root CA certificates when Node TLS API is available and degrades safely otherwise', () => {
    let appliedCerts: readonly string[] | undefined;
    const res = trustSystemCertificates({
      getCACertificates: (kind?: string) => (kind === 'system' ? ['CERT_A', 'CERT_SYS'] : ['CERT_A']),
      setDefaultCACertificates: (certs: readonly string[]) => {
        appliedCerts = certs;
      },
    } as never);
    assert.equal(res.applied, true);
    assert.equal(res.addedCount, 1);
    assert.deepEqual(appliedCerts, ['CERT_A', 'CERT_SYS']);

    const noop = trustSystemCertificates({} as never);
    assert.equal(noop.applied, false);
    assert.equal(noop.reason, 'api_unavailable');
  });

  it('reads macOS reduced motion preference safely', () => {
    assert.equal(readSystemReducedMotion({ platform: 'darwin', getUserDefault: () => true }), true);
    assert.equal(readSystemReducedMotion({ platform: 'darwin', getUserDefault: () => false }), false);
    assert.equal(readSystemReducedMotion({ platform: 'linux', getUserDefault: () => true }), false);
  });
});

describe('Batch 1 — Track B: Built-in Tools P1', () => {
  it('propagates allowWebSearch, opens render_html_preview to Tasks, and closes memory/history/bot discovery & schedule P1', async () => {
    const dir = makeTempDir('tidehand-b1-tools-');
    const store = openWorkspace(dir);
    try {
      const runtime = createRuntime(store);
      const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
      let triggeredScheduleId = '';
      domains.bindRuntimePorts({
        scheduleRunNowHook: (scheduleId) => {
          triggeredScheduleId = scheduleId;
          return { runId: 'run-now-1' };
        },
      });

      const botA = domains.handlers['bots.save']({
        name: 'Research BOT',
        role: 'Secret internal prompt instructions',
        summary: 'Deep research helper',
        allowWebSearch: true,
      }) as { id: string; version: number; allowWebSearch?: boolean };
      assert.equal(botA.allowWebSearch, true);

      const botB = domains.handlers['bots.save']({
        name: 'Writing BOT',
        role: 'Secret writer prompt',
        summary: 'Drafts docs',
      }) as { id: string };

      const task = domains.handlers['flows.save']({
        name: 'Chart Task',
        goal: 'Render a visual summary',
        steps: ['Render chart'],
        output: 'HTML preview',
        allowWebSearch: true,
      }) as { id: string; allowWebSearch?: boolean };
      assert.equal(task.allowWebSearch, true);

      // 1. Task exposes render_html_preview & allowWebSearch metadata and executes render_html_preview cleanly.
      const taskRun = runtime.runs.start({
        requestId: 'b1-task-preview',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: task.id },
        target: { flowId: task.id },
        input: {},
      });
      const taskPrepared = await domains.prepare(taskRun);
      assert.equal(taskPrepared.metadata?.allowWebSearch, true);
      assert.ok((taskPrepared.tools ?? []).some((t: { name: string }) => t.name === 'render_html_preview'));

      const recordedBlocks: Data[] = [];
      const taskPreviewResult = (await domains.callTool(
        {
          run: taskRun,
          prepared: taskPrepared,
          signal: new AbortController().signal,
          attempt: () => 'att-1',
          recordUiBlock: (block) => recordedBlocks.push(block as unknown as Data),
          phase() {},
          delta() {},
          ask: async () => ({ decision: 'allow' }),
          callTool: async () => ({}),
        },
        'att-1',
        'tc-1',
        'render_html_preview',
        {
          title: 'Task Report',
          html: '<div>OK</div>',
        },
      )) as { ok: boolean; rendered: boolean };
      assert.equal(taskPreviewResult.ok, true);
      assert.equal(recordedBlocks.length, 1);

      // 2. BOT chat: allowWebSearch metadata, list_bots, propose_memory (pending only), forget_memory, session_history_read, schedule_run_now.
      const createdSession = domains.handlers['conversations.create']({ botId: botA.id, title: 'Prior session' }) as {
        id: string;
      };
      const sessionId = createdSession.id;
      const submitted = domains.handlers['conversations.send']({
        botId: botA.id,
        sessionId,
        text: 'Remember I prefer TypeScript strict mode.',
        requestId: 'b1-bot-msg-1',
      }) as { runId: string };
      const botRun = runtime.runs.get(submitted.runId)!;
      const botPrepared = await domains.prepare(botRun);
      assert.equal(botPrepared.metadata?.allowWebSearch, true);

      const execCtx = {
        run: botRun,
        prepared: botPrepared,
        signal: new AbortController().signal,
        attempt: () => 'att-2',
        phase() {},
        delta() {},
        ask: async () => ({ decision: 'allow' }),
        callTool: async () => ({}),
      };

      // list_bots via tool_call does not leak `role`.
      const listBotsRes = (await domains.callTool(execCtx, 'att-2', 'tc-bots', 'tool_call', {
        name: 'list_bots',
        arguments: { query: 'Writing' },
      })) as { bots: Array<Record<string, unknown>> };
      assert.equal(listBotsRes.bots.length, 1);
      assert.equal(listBotsRes.bots[0]!.id, botB.id);
      assert.equal(listBotsRes.bots[0]!.role, undefined);

      // propose_memory directly saves with Undo on owner 1:1 workspace_auto BOTs.
      const proposeRes = (await domains.callTool(execCtx, 'att-2', 'tc-prop', 'propose_memory', {
        text: 'User prefers TypeScript strict mode.',
      })) as {
        proposed: boolean;
        saved: boolean;
        directApplied: boolean;
        pendingApproval: boolean;
        memoryId: string;
        controlActionId: string;
      };
      assert.equal(proposeRes.proposed, true);
      assert.equal(proposeRes.saved, true);
      assert.equal(proposeRes.directApplied, true);
      assert.equal(proposeRes.pendingApproval, false);
      assert.ok(proposeRes.memoryId);
      assert.ok(proposeRes.controlActionId);
      const activeAfterDirect = domains.handlers['memory.list']({ botId: botA.id }) as Array<{ id: string }>;
      assert.ok(activeAfterDirect.some((m) => m.id === proposeRes.memoryId));

      // forget_memory disables it cleanly.
      const forgetRes = (await domains.callTool(execCtx, 'att-2', 'tc-forget', 'tool_call', {
        name: 'forget_memory',
        arguments: { memoryId: proposeRes.memoryId, reason: 'No longer relevant' },
      })) as { forgotten: boolean };
      assert.equal(forgetRes.forgotten, true);
      const storedMem = store.get<{ id: string; enabled: boolean }>('memories', proposeRes.memoryId);
      assert.equal(storedMem?.enabled, false);

      // Under `ask` policy, owner 1:1 propose_memory auto-persists by default (opt-out) with a reversible receipt,
      // and stages a pending candidate when `writeMode` is explicitly set to `suggest_only`.
      const askBot = domains.handlers['bots.save']({
        name: 'Strict BOT',
        role: 'Asks before writing',
        permissionPolicy: 'ask',
      }) as { id: string };
      const askSession = domains.handlers['conversations.create']({ botId: askBot.id, title: 'Ask session' }) as {
        id: string;
      };
      const askSent = domains.handlers['conversations.send']({
        botId: askBot.id,
        sessionId: askSession.id,
        text: 'Remember I prefer tabs.',
        requestId: 'b1-bot-msg-ask',
      }) as { runId: string };
      const askRun = runtime.runs.get(askSent.runId)!;
      const askPrepared = await domains.prepare(askRun);
      const askExec = { ...execCtx, run: askRun, prepared: askPrepared };
      const askPropose = (await domains.callTool(askExec, 'att-2b', 'tc-prop-ask', 'propose_memory', {
        text: 'User prefers tabs.',
      })) as { saved: boolean; directApplied: boolean; pendingApproval: boolean; memoryId: string };
      assert.equal(askPropose.saved, true);
      assert.equal(askPropose.directApplied, true);
      assert.equal(askPropose.pendingApproval, false);
      assert.equal((domains.handlers['memory.list']({ botId: askBot.id }) as Array<unknown>).length, 1);

      domains.handlers['memory.saveReviewSettings']({
        botId: askBot.id,
        writeMode: 'suggest_only',
      });
      const askSuggestOnly = (await domains.callTool(askExec, 'att-2c', 'tc-prop-ask-suggest', 'propose_memory', {
        text: 'User prefers 2-space indentation in JSON.',
      })) as { proposed: boolean; candidateId: string; pendingApproval: boolean };
      assert.equal(askSuggestOnly.proposed, true);
      assert.equal(askSuggestOnly.pendingApproval, true);
      const candidates = domains.handlers['memory.candidates']({ botId: askBot.id }) as Array<{
        id: string;
        status: string;
      }>;
      assert.ok(candidates.some((c) => c.id === askSuggestOnly.candidateId && c.status === 'pending'));

      // session_history_read returns the user message in that session.
      const readHist = (await domains.callTool(execCtx, 'att-2', 'tc-read-hist', 'tool_call', {
        name: 'session_history_read',
        arguments: { sessionId, limit: 10 },
      })) as { messages: Array<{ text: string }> };
      assert.ok(readHist.messages.some((m) => m.text.includes('TypeScript strict mode')));

      // schedule_run_now triggers onRunNow hook after approval.
      store.put('schedules', {
        id: 'sched-b1',
        version: 1,
        owner: { kind: 'bot', id: botA.id },
        name: 'Morning digest',
        mode: 'bot',
        targetId: botA.id,
        sessionId,
        instruction: 'Check status',
        frequency: 'daily',
        time: '09:00',
        timeZone: 'UTC',
        enabled: true,
      });
      const runNowRes = (await domains.callTool(execCtx, 'att-2', 'tc-run-now', 'tool_call', {
        name: 'schedule_run_now',
        arguments: { scheduleId: 'sched-b1' },
      })) as { started: boolean; runId: string };
      assert.equal(runNowRes.started, true);
      assert.equal(triggeredScheduleId, 'sched-b1');
      assert.equal(runNowRes.runId, 'run-now-1');

      // 3. BOT scheduled run exposes schedule_report_no_update and settles quietly with result.noUpdate = true.
      const schedRun = runtime.runs.start({
        requestId: 'b1-sched-quiet',
        trigger: 'schedule',
        executor: { kind: 'bot', id: botA.id },
        target: { sessionId },
        input: { text: 'Check updates' },
        origin: { scheduleId: 'sched-b1' },
      });
      const schedPrepared = await domains.prepare(schedRun);
      assert.ok((schedPrepared.tools ?? []).some((t: { name: string }) => t.name === 'schedule_report_no_update'));
      await domains.callTool(
        {
          run: schedRun,
          prepared: schedPrepared,
          signal: new AbortController().signal,
          attempt: () => 'att-3',
          phase() {},
          delta() {},
          ask: async () => ({ decision: 'allow' }),
          callTool: async () => ({}),
        },
        'att-3',
        'tc-quiet',
        'schedule_report_no_update',
        { reason: 'Nothing changed' },
      );
      const settledSched = store.put('runs', { ...schedRun, status: 'succeeded', text: 'Nothing changed' });
      domains.settle(settledSched as never, schedPrepared);
      const storedRun = store.get<{ id: string; result?: { noUpdate?: boolean } }>('runs', schedRun.id);
      assert.equal(storedRun?.result?.noUpdate, true);
      assert.equal(store.get('messages', `run:${schedRun.id}`), undefined);

      // Keep models variable unused check clean.
      const _modelsRef: Models | undefined = undefined;
      assert.equal(_modelsRef, undefined);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Batch 1 — Track C: Usage Analytics P1 & Multi-provider Quotas', () => {
  it('computes P50/P95, harness/routing/tools breakdowns, long-context tiering, models.dev ETag sync, export, budget & clear', async () => {
    const dir = makeTempDir('tidehand-b1-usage-');
    const store = openWorkspace(dir);
    try {
      // Long-context tier pricing check (>200k input tokens).
      assert.deepEqual(longContextMultipliers('claude-sonnet-4-6', 250_000), { input: 2, output: 1.5 });
      assert.deepEqual(longContextMultipliers('claude-sonnet-4-6', 100_000), { input: 1, output: 1 });
      const tiered = estimateRunCost({
        billingKind: 'api',
        modelId: 'claude-sonnet-4-6',
        usage: { inputTokens: 300_000, outputTokens: 10_000, totalTokens: 310_000 },
        tariff: { input: 3, output: 15, currency: 'USD', source: 'catalog_bundled' },
      });
      // Expected: (300k * 3 * 2 + 10k * 15 * 1.5) / 1M = (1.8 + 0.225) = 2.025
      assert.ok(Math.abs((tiered.costUsd ?? 0) - 2.025) < 1e-6);

      // Seed a connection + bot + 3 settled runs (1 unpriced custom model).
      store.put('bots', {
        id: 'bot-u1',
        version: 1,
        name: 'Analyst',
        role: 'r',
        archived: false,
        historyEpoch: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      store.put('model_connections', {
        id: 'conn-1',
        version: 1,
        name: 'OpenRouter',
        kind: 'pi',
        enabled: true,
        identityEpoch: 1,
        presetId: 'openrouter',
        authMode: 'api-key',
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });

      const now = Date.now();
      let savedExport = '';
      let fetchCalls = 0;
      const usage = createUsageService(store, {
        root: dir,
        saveExportFile: async (_name, content) => {
          savedExport = content;
          return { saved: true, path: '/tmp/usage.csv' };
        },
        fetchPricing: async (_url, init) => {
          fetchCalls += 1;
          const headers = init?.headers as Record<string, string> | undefined;
          if (headers?.['if-none-match'] === '"etag-v1"') {
            return new Response(null, { status: 304 });
          }
          return new Response(
            JSON.stringify({
              custom: {
                models: {
                  'my-new-model': { cost: { input: 2, output: 8, cache_read: 0.2 } },
                },
              },
            }),
            { status: 200, headers: { etag: '"etag-v1"' } },
          );
        },
      });

      const makeRun = (
        id: string,
        modelId: string,
        ttftMs: number,
        genMs: number,
        outTok: number,
        decision: string,
        withTool = false,
      ) => {
        const run = {
          id,
          status: 'succeeded',
          createdAt: now - 5_000,
          startedAt: now - 4_000,
          endedAt: now - 1_000,
          text: 'done',
          request: {
            requestId: `req-${id}`,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-u1' },
            target: { sessionId: 's1' },
          },
          actualModel: {
            connectionId: 'conn-1',
            connectionName: 'OpenRouter',
            harness: 'pi',
            modelId,
            routeId: 'r1',
            routeName: 'Smart Route',
            decision,
          },
          usage: { inputTokens: 1_000, outputTokens: outTok, reasoningTokens: 200, totalTokens: 1_000 + outTok + 200 },
          timing: { ttftMs, generationMs: genMs },
          steps: withTool
            ? [
                {
                  id: 'st-1',
                  kind: 'tool',
                  name: 'read_file',
                  status: 'succeeded',
                  startedAt: now - 3_000,
                  endedAt: now - 2_850,
                },
              ]
            : [],
        };
        store.put('runs', run);
        usage.onRunSettled(run as never);
      };

      makeRun('run-1', 'gpt-5', 200, 1_000, 100, 'initial', true);
      makeRun('run-2', 'gpt-5', 400, 2_000, 200, 'fallback', true);
      makeRun('run-3', 'my-new-model', 600, 1_000, 50, 'initial', false);

      // Verify breakdowns & P50/P95.
      const dto = usage.handlers['usage.dashboard']({ range: '30d', groupBy: 'harness' }) as {
        totals: { p50TtftMs: number | null; p95TtftMs: number | null; p50TokensPerSec: number | null };
        breakdowns: { harness: unknown[]; routing: unknown[]; tools: Array<{ label: string; runs: number }> };
        integrity: { unpricedCount: number };
      };
      assert.equal(dto.totals.p50TtftMs, 400);
      assert.ok((dto.totals.p95TtftMs ?? 0) >= 580);
      assert.ok(dto.totals.p50TokensPerSec !== null);
      assert.equal(dto.breakdowns.harness.length, 1);
      assert.equal(dto.breakdowns.routing.length, 2);
      assert.equal(dto.breakdowns.tools[0]?.label, 'read_file');
      assert.equal(dto.breakdowns.tools[0]?.runs, 2);
      assert.equal(dto.integrity.unpricedCount, 1);

      // Sync models.dev pricing -> reprices `my-new-model`, second sync hits 304 Not Modified.
      const sync1 = (await usage.handlers['usage.refreshPricing']({})) as { updated: boolean; repricedRuns: number };
      assert.equal(sync1.updated, true);
      assert.equal(sync1.repricedRuns, 1);
      const sync2 = (await usage.handlers['usage.refreshPricing']({})) as { notModified: boolean };
      assert.equal(sync2.notModified, true);
      assert.equal(fetchCalls, 2);

      // Budget preferences & CSV export.
      await usage.handlers['usage.setPreferences']({ currency: 'CNY', dailyBudgetUsd: 0.001, retentionDays: 90 });
      const afterPref = usage.handlers['usage.dashboard']({ range: '30d' }) as {
        preferences: { currency: string; retentionDays: number };
        budgetStatus: { dailyState: string };
      };
      assert.equal(afterPref.preferences.currency, 'CNY');
      assert.equal(afterPref.preferences.retentionDays, 90);
      assert.equal(afterPref.budgetStatus.dailyState, 'exceeded');

      const exp = (await usage.handlers['usage.export']({ format: 'csv', range: '30d' })) as {
        saved: boolean;
        rows: number;
      };
      assert.equal(exp.saved, true);
      assert.equal(exp.rows, 3);
      assert.ok(savedExport.includes('runId,occurredAt'));
      assert.ok(savedExport.includes('my-new-model'));

      // Clear ledger must NOT delete bots or runs.
      const cleared = usage.handlers['usage.clear']({}) as { deletedRuns: number };
      assert.equal(cleared.deletedRuns, 3);
      assert.equal(store.list('bots').length, 1);
      assert.equal(store.list('runs').length, 3);

      // Direct sync catalog helper check for empty root.
      const noRoot = await syncModelsDevPricingCatalog({});
      assert.equal(noRoot.error, 'NO_CACHE_ROOT');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses OpenRouter, Kimi Code, and OpenCode Go quota payloads while blocking private HTTP probes for Antigravity', async () => {
    assert.equal(supportsConnectionQuota({ kind: 'pi', presetId: 'openrouter' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'antigravity', authMode: 'local' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'antigravity', authMode: 'subscription' }), true);
    assert.equal(supportsConnectionQuota({ kind: 'antigravity', authMode: 'api-key' }), false);
    assert.equal(supportsConnectionQuota({ kind: 'opencode' }), true);

    const orQuota = parseOpenRouterCredits({ data: { total_credits: 100, total_usage: 25 } });
    assert.equal(orQuota?.windows[0]?.remaining, 75);
    assert.equal(orQuota?.credits, true);

    const kimiQuota = parseKimiCodeUsage({
      usage: { limit: 1000, remaining: 400, resetTime: '2026-12-01T00:00:00Z' },
    });
    assert.equal(kimiQuota?.windows[0]?.remaining, 40);

    const ocQuota = parseOpenCodeGoUsage({
      rollingUsage: { usagePercent: 30, resetInSec: 3600 },
      weeklyUsage: { usagePercent: 10, resetInSec: 86400 },
    });
    assert.equal(ocQuota?.windows.length, 2);
    assert.equal(ocQuota?.windows[0]?.remaining, 70);

    // Anti-ban guardrail: Antigravity must make 0 external quota requests even when credentials are present.
    let agFetchCalls = 0;
    const agQuota = await readExternalConnectionQuota(
      {
        id: 'agy-no-quota',
        version: 1,
        name: 'Google · Antigravity',
        kind: 'antigravity',
        authMode: 'api-key',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      { apiKey: 'AIza-should-never-probe-quota' },
      async () => {
        agFetchCalls++;
        return new Response('{}', { status: 200 });
      },
    );
    assert.equal(agQuota, null);
    assert.equal(agFetchCalls, 0);
  });
});

describe('Batch 1 — Track D: Diagnostics P1 (timed protocol trace, TraceFile, manual backup & rotation)', () => {
  it('enforces 30m local-only protocol trace stripping, exports trace-summary.json, and manages backups with rotation', async () => {
    const dir = makeTempDir('tidehand-b1-diag-');
    const store = openWorkspace(dir);
    let fakeNow = 1_700_000_000_000;
    try {
      const diag = createDiagnosticsService({
        root: dir,
        logDir: join(dir, 'logs'),
        crashDumpsDir: join(dir, 'crash-dumps'),
        store,
        appVersion: '0.1.0',
        isPackaged: true,
        now: () => fakeNow,
        hooks: {
          saveZipFile: async () => ({ saved: true, path: '/tmp/diag.zip' }),
          openPath: async () => true,
          openExternalUrl: async () => true,
          copyToClipboard: () => true,
        },
      });

      // Enable 30m protocol trace -> records localOnly frame -> strictly excluded from bundle.
      diag.handlers['diagnostics.updateConfig']({ protocolTraceEnabled: true, protocolTraceMinutes: 30 });
      assert.equal(diag.getState().protocolTraceActive, true);
      const traced = diag.logger.protocolTrace('models:protocol', 'RPC -> initialize', { method: 'initialize' });
      assert.equal(traced?.localOnly, true);

      // Record trace spans & verify trace-summary.json is emitted in bundle while localOnly record is stripped.
      diag.trace.record({ category: 'startup', name: 'desktop.ready', durationMs: 420, ok: true });
      diag.trace.record({ category: 'ipc', name: 'usage.dashboard', durationMs: 350, ok: true });
      const bundle = buildDiagnosticBundle(
        {
          store,
          logger: diag.logger,
          appVersion: '0.1.0',
          isPackaged: true,
          rosettaTranslated: false,
          crashDumps: [],
          traceSummary: diag.trace.summarize(),
          now: () => fakeNow,
        },
        { mode: 'standard' },
      );

      const runtimeEntry = bundle.entries.find((e) => e.path === 'logs/runtime.ndjson');
      assert.ok(
        !runtimeEntry?.previewText?.includes('RPC -> initialize'),
        'localOnly protocol trace must never be exported',
      );
      const traceEntry = bundle.entries.find((e) => e.path === 'logs/trace-summary.json');
      assert.ok(traceEntry?.previewText?.includes('desktop.ready'));

      // Advance clock past 30 minutes -> protocol trace automatically expires.
      fakeNow += 31 * 60_000;
      assert.equal(diag.logger.isProtocolTraceActive(), false);
      assert.equal(diag.getState().protocolTraceActive, false);

      // Manual backup + rotation + restore round-trip.
      store.put('bots', {
        id: 'b-keep',
        version: 1,
        name: 'Before Backup',
        role: 'r',
        archived: false,
        historyEpoch: 0,
        createdAt: 1,
        updatedAt: 1,
      });
      const b1 = createManualBackup(store.db!, dir, 3);
      assert.equal(b1.kind, 'manual');
      const b2 = createManualBackup(store.db!, dir, 3);
      const b3 = createManualBackup(store.db!, dir, 3);
      const auto1 = snapshotBeforeMigration(store.db!, dir, 3);
      const auto2 = snapshotBeforeMigration(store.db!, dir, 3);
      const auto3 = snapshotBeforeMigration(store.db!, dir, 3);
      assert.equal(auto1.kind, 'migration');
      assert.equal(listMigrationBackups(dir).length, 6);

      // Rotation prunes only automatic (`migration`) snapshots and preserves every manual backup.
      const pruned = pruneOldBackups(dir, { maxAutoBackups: 2 });
      assert.equal(pruned.removedBackups, 1);
      const remaining = listMigrationBackups(dir);
      assert.equal(remaining.filter((item) => item.kind === 'manual').length, 3);
      assert.equal(remaining.filter((item) => item.kind === 'migration').length, 2);
      assert.ok(auto2.id && auto3.id);

      // Restore b3 (or b2) cleanly archives current SQLite under pre-restore-*.
      const targetId = listMigrationBackups(dir)[0]!.id;
      const restored = restoreFromBackup(dir, targetId);
      assert.equal(restored.restoredId, targetId);
      assert.ok(restored.previousArchiveDir?.includes('pre-restore-'));
      assert.ok(b2.id && b3.id);

      // TraceRecorder standalone check.
      const standaloneTrace = createTraceRecorder({ logDir: join(dir, 'logs2') });
      standaloneTrace.record({ category: 'run', name: 'bot:bot_message', durationMs: 100, ok: true });
      standaloneTrace.record({
        category: 'run',
        name: 'bot:bot_message',
        durationMs: 300,
        ok: false,
        errorCode: 'TIMEOUT',
      });
      const summary = standaloneTrace.summarize();
      assert.equal(summary.totalSpans, 2);
      assert.equal(summary.entries[0]?.p50Ms, 200);
      assert.equal(summary.entries[0]?.errorCount, 1);
      standaloneTrace.close();

      await diag.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
