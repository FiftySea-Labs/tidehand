import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';
import { openWorkspace } from '../src/main/storage/sqlite.ts';
import { TABLE, writeQuota } from '../src/main/models/routes.ts';
import { localDayKey } from '../src/main/usage/ledger.ts';
import { resolveElectronLaunchSpec } from './e2e/resolve-app.mjs';

const launchSpec = resolveElectronLaunchSpec();
const evidenceDir = resolve(process.env.TIDEHAND_EVIDENCE ?? 'out/acceptance/usage-analytics-p0');
mkdirSync(evidenceDir, { recursive: true });

const userData = mkdtempSync(join(tmpdir(), 'tidehand-usage-p0-smoke-'));
const workspaceRoot = join(userData, 'workspace');
const store = openWorkspace(workspaceRoot);
const now = Date.now();

store.put('bots', {
  id: 'bot-harbor',
  name: 'Harbor',
  role: 'Project planning',
  archived: false,
  version: 1,
  createdAt: now - 30 * 86_400_000,
});
store.put('bots', {
  id: 'bot-atlas',
  name: 'Atlas',
  role: 'Deep research',
  archived: false,
  version: 1,
  createdAt: now - 25 * 86_400_000,
});
store.put('flows', {
  id: 'task-brief',
  name: 'Weekly Brief',
  goal: 'Compile weekly brief',
  archived: false,
  version: 1,
  createdAt: now - 20 * 86_400_000,
});
store.put('bot_sessions', {
  id: 'sess-harbor-1',
  botId: 'bot-harbor',
  title: 'Q4 roadmap',
  createdAt: now - 86_400_000,
  updatedAt: now,
});

const codexConn = {
  id: 'conn-codex',
  version: 1,
  name: 'Codex Pro',
  kind: 'codex',
  enabled: true,
  identityEpoch: 1,
  authMode: 'subscription',
  accountLabel: 'user@example.com',
  configStatus: 'passed',
  catalogStatus: 'passed',
  authStatus: 'passed',
};
const orConn = {
  id: 'conn-or',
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
const ollamaConn = {
  id: 'conn-ollama',
  version: 1,
  name: 'Ollama Local',
  kind: 'pi',
  presetId: 'ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  enabled: true,
  identityEpoch: 1,
  configStatus: 'passed',
  catalogStatus: 'passed',
  authStatus: 'passed',
};
store.put(TABLE.connection, codexConn);
store.put(TABLE.connection, orConn);
store.put(TABLE.connection, ollamaConn);
const deepseekConn = {
  id: 'conn-deepseek',
  version: 1,
  name: 'DeepSeek',
  kind: 'pi',
  presetId: 'deepseek',
  authMode: 'api-key',
  baseUrl: 'https://api.deepseek.com',
  enabled: true,
  identityEpoch: 1,
  configStatus: 'passed',
  catalogStatus: 'passed',
  authStatus: 'passed',
};
store.put(TABLE.connection, deepseekConn);
writeQuota(store, codexConn, {
  observedAt: now,
  credits: false,
  windows: [
    { remaining: 74, minutes: 300, resetsAt: now + 135 * 60_000 },
    { remaining: 42, minutes: 10080, resetsAt: now + 4 * 86_400_000 },
  ],
});
writeQuota(store, orConn, {
  observedAt: now,
  credits: true,
  windows: [{ remaining: 73 }],
  balances: [{ currency: 'USD', amount: 14.6, total: 20 }],
});
writeQuota(store, deepseekConn, {
  observedAt: now,
  credits: true,
  windows: [],
  balances: [{ currency: 'CNY', amount: 48.2 }],
});

store.put('settings', {
  id: 'usage_backfill_v1',
  completedAt: new Date(now).toISOString(),
  collectionStartedAt: new Date(now - 30 * 86_400_000).toISOString(),
  backfilledCount: 0,
});

const insert = store.db.prepare(`
  INSERT INTO usage_ledger (
    run_id, device_id, occurred_at, local_day, executor_kind, executor_id, executor_name,
    session_id, trigger_kind, parent_run_id, status, error_code,
    connection_id, connection_name, provider_key, harness, model_id,
    route_id, route_name, routing_reason, dispatch_decision, fallback_reason, attempt_count,
    billing_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
    total_tokens, incomplete_usage, cost_kind, cost_usd, cost_currency, pricing_source,
    queued_ms, ttft_ms, duration_ms, generation_ms, tool_calls, tool_errors, child_runs, backfilled
  ) VALUES (?, 'local', ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1,
    ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'USD', ?, 40, ?, ?, ?, ?, 0, 0, 0)
`);

store.transaction(() => {
  for (let d = 0; d < 28; d++) {
    const baseTs = now - d * 86_400_000;
    const day = localDayKey(baseTs);
    const in1 = 4200 + (d % 5) * 900;
    const out1 = 1400 + (d % 4) * 350;
    const cr1 = 12000 + (d % 3) * 4000;
    const cw1 = 1500;
    insert.run(
      `run-or-${d}`,
      baseTs - 3600_000,
      day,
      'bot',
      'bot-harbor',
      'Harbor',
      'sess-harbor-1',
      'bot_message',
      d === 7 ? 'failed' : 'succeeded',
      'conn-or',
      'OpenRouter',
      'openrouter',
      'pi',
      'claude-sonnet-5',
      'route-main',
      'Primary Route',
      'cheapest',
      d === 2 ? 'fallback' : 'initial',
      'api',
      in1,
      out1,
      cr1,
      cw1,
      0,
      in1 + out1 + cr1 + cw1,
      'actual_estimate',
      (in1 * 2 + out1 * 10 + cr1 * 0.2 + cw1 * 2.5) / 1_000_000,
      'catalog_bundled',
      620 + (d % 4) * 80,
      3200 + (d % 3) * 400,
      2500,
      2,
    );
    if (d % 2 === 0 || d < 5) {
      const in2 = 6000 + (d % 3) * 1200;
      const out2 = 2200;
      const cr2 = 18000;
      const r2 = 800;
      insert.run(
        `run-codex-${d}`,
        baseTs - 1800_000,
        day,
        'flow',
        'task-brief',
        'Weekly Brief',
        null,
        'schedule',
        'succeeded',
        'conn-codex',
        'Codex Pro',
        'openai',
        'codex',
        'gpt-5.3-codex',
        null,
        null,
        null,
        'initial',
        'subscription',
        in2,
        out2,
        cr2,
        0,
        r2,
        in2 + out2 + cr2 + r2,
        'subscription_value',
        (in2 * 1.75 + (out2 + r2) * 14 + cr2 * 0.175) / 1_000_000,
        'catalog_bundled',
        480,
        4100,
        3600,
        1,
      );
    }
    if (d % 3 === 0) {
      insert.run(
        `run-local-${d}`,
        baseTs - 900_000,
        day,
        'bot',
        'bot-atlas',
        'Atlas',
        null,
        'memory_review',
        'succeeded',
        'conn-ollama',
        'Ollama Local',
        'ollama',
        'pi',
        'qwen3-32b',
        null,
        null,
        null,
        'initial',
        'local',
        3000,
        900,
        0,
        0,
        0,
        3900,
        'free',
        0,
        'none',
        260,
        1800,
        1540,
        0,
      );
    }
  }
});

store.put('runs', {
  id: 'run-or-0',
  request: {
    requestId: 'req-or-0',
    trigger: 'bot_message',
    executor: { kind: 'bot', id: 'bot-harbor' },
    target: { sessionId: 'sess-harbor-1' },
  },
  status: 'succeeded',
  lastSeq: 2,
  createdAt: now - 3604_000,
  startedAt: now - 3603_500,
  endedAt: now - 3600_000,
  text: 'Prepared the Q4 roadmap summary with milestone owners and risk callouts.',
  actualModel: {
    connectionId: 'conn-or',
    connectionName: 'OpenRouter',
    modelId: 'claude-sonnet-5',
    harness: 'pi',
    routeName: 'Primary Route',
    effectiveRoute: 'Primary Route',
    routingReason: 'cheapest',
    decision: 'initial',
  },
  usage: {
    inputTokens: 4200,
    outputTokens: 1400,
    cacheReadTokens: 12000,
    cacheWriteTokens: 1500,
    cachedTokens: 12000,
    totalTokens: 19100,
  },
  timing: {
    queuedMs: 500,
    ttftMs: 620,
    durationMs: 3500,
    generationMs: 2880,
    tokensPerSec: 48.6,
  },
});

store.close();

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const app = await electron.launch({
  executablePath: launchSpec.executablePath,
  env,
  args: [...launchSpec.baseArgs, `--tidehand-test-data=${userData}`, '--use-mock-keychain'],
});

const pageErrors = [];
const consoleErrors = [];

try {
  const win = await app.firstWindow();
  win.on('pageerror', (err) => pageErrors.push(err.message));
  win.on('console', (msg) => {
    if (
      msg.type() === 'error' &&
      !msg.text().includes('violates the following Content Security Policy directive: "font-src \'self\'"')
    ) {
      consoleErrors.push(msg.text());
    }
  });
  await win.waitForFunction(() => typeof window.tidehand?.invoke === 'function');

  await win.setViewportSize({ width: 1280, height: 860 });
  await win.evaluate(async () => {
    const cur = await window.tidehand.invoke('appearance.get');
    const ver = cur.ok ? cur.value.preference.version : 1;
    await window.tidehand.invoke('appearance.update', {
      expectedVersion: ver,
      patch: { mode: 'light', themeId: 'stone' },
    });
    localStorage.setItem('tidehand.preferences', JSON.stringify({ language: 'en', theme: 'light' }));
    location.hash = '#/settings/usage';
  });
  await win.reload();
  await win.waitForSelector('.usage-hero-stage', { timeout: 10_000 });
  await win.waitForTimeout(500);

  const stats = await win.evaluate(() => {
    const svgShapes = document.querySelectorAll(
      '.usage-svg-chart-wrap svg path, .usage-svg-chart-wrap svg rect',
    ).length;
    const heatCells = document.querySelectorAll('.usage-heat-cell:not(.empty)').length;
    const heatScroll = document.querySelector('.usage-heatmap-scroll');
    const alignedRight =
      !heatScroll || heatScroll.scrollWidth <= heatScroll.clientWidth + 2 || heatScroll.scrollLeft > 0;
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 2;
    return { svgShapes, heatCells, alignedRight, overflow };
  });
  console.log('LIGHT_EN_STATS', JSON.stringify(stats));
  assert.ok(stats.svgShapes >= 5, `Expected pure SVG bar chart shapes >= 5, got ${stats.svgShapes}`);
  assert.ok(stats.heatCells >= 180, `Expected heatmap cells >= 180, got ${stats.heatCells}`);
  assert.equal(stats.alignedRight, true, 'Expected heatmap to align to latest dates on right');
  assert.equal(stats.overflow, false, 'Expected zero horizontal overflow at 1280px Light EN');

  await win.screenshot({ path: join(evidenceDir, 'usage-light-en.png') });

  // Scroll to capture the pure SVG chart, Activity Heatmap, and Breakdown table with an expanded L1 row detail
  await win.locator('.usage-trend-block').scrollIntoViewIfNeeded();
  await win.waitForTimeout(300);
  const firstBreakdownRow = win.locator('tr.usage-expandable-row').first();
  await firstBreakdownRow.click();
  await win.waitForTimeout(320);
  await win.screenshot({ path: join(evidenceDir, 'usage-light-en-chart-breakdown.png') });
  await firstBreakdownRow.click();
  await win.waitForTimeout(200);

  // Verify interactive heatmap click syncs date filter and switches chart to 24h hourly buckets
  await win.locator('.usage-heat-cell[data-level="4"], .usage-heat-cell[data-level="3"]').first().click();
  await win.waitForSelector('.usage-clear-day', { timeout: 5_000 });
  await win.locator('.usage-trend-block').scrollIntoViewIfNeeded();
  await win.waitForTimeout(250);
  await win.screenshot({ path: join(evidenceDir, 'usage-light-en-hourly.png') });
  await win.locator('.usage-clear-day').click();
  await win.waitForTimeout(250);

  // Switch to Dark + Simplified Chinese + Est. cost
  await win.evaluate(async () => {
    const cur = await window.tidehand.invoke('appearance.get');
    const ver = cur.ok ? cur.value.preference.version : 2;
    await window.tidehand.invoke('appearance.update', {
      expectedVersion: ver,
      patch: { mode: 'dark', themeId: 'stone' },
    });
    localStorage.setItem('tidehand.preferences', JSON.stringify({ language: 'zh-CN', theme: 'dark' }));
  });
  await win.reload();
  await win.waitForSelector('.usage-hero-stage', { timeout: 10_000 });
  await win.waitForTimeout(450);
  await win.getByRole('group', { name: '统计口径' }).getByRole('button', { name: '估算费用' }).click();
  await win.waitForTimeout(450);
  await win.screenshot({ path: join(evidenceDir, 'usage-dark-zh.png') });

  // Scroll down to inspect Breakdown & Run drilldown tables
  await win.locator('.usage-runs-table').scrollIntoViewIfNeeded();
  await win.waitForTimeout(300);
  await win.screenshot({ path: join(evidenceDir, 'usage-dark-zh-tables.png') });

  // Hover row to reveal jump link and click through to seeded RunDetail (`run-or-0`)
  const targetRunLink = win.locator('a[href="#/runs/run-or-0"]').first();
  await targetRunLink.locator('xpath=ancestor::tr').hover();
  await win.waitForTimeout(150);
  await targetRunLink.click();
  await win.waitForSelector('.run-canvas', { timeout: 8_000 });
  await win.locator('.run-disclosure-strip.is-audit').click();
  await win.waitForTimeout(350);
  const runText = await win.locator('body').textContent();
  assert.ok(runText?.includes('Token 用量') && runText.includes('TTFT'), 'Run detail should show Token 用量 and TTFT');
  await win.screenshot({ path: join(evidenceDir, 'run-detail-usage.png') });

  // Narrow 420px check
  await win.evaluate(() => {
    location.hash = '#/settings/usage';
  });
  await win.setViewportSize({ width: 420, height: 840 });
  await win.waitForSelector('.usage-hero-stage', { timeout: 8_000 });
  await win.waitForTimeout(350);
  const narrowOverflow = await win.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  console.log('NARROW_420_OVERFLOW', narrowOverflow);
  assert.equal(narrowOverflow, false, 'Expected zero horizontal overflow at 420px narrow width');
  await win.screenshot({ path: join(evidenceDir, 'usage-narrow-420.png') });

  // High Contrast light check
  await win.setViewportSize({ width: 1280, height: 860 });
  await win.evaluate(async () => {
    const cur = await window.tidehand.invoke('appearance.get');
    const ver = cur.ok ? cur.value.preference.version : 3;
    await window.tidehand.invoke('appearance.update', {
      expectedVersion: ver,
      patch: { mode: 'light', highContrast: true },
    });
  });
  await win.waitForTimeout(400);
  await win.screenshot({ path: join(evidenceDir, 'usage-high-contrast.png') });

  assert.deepEqual(pageErrors, [], `Unexpected pageerror: ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `Unexpected console error: ${consoleErrors.join('; ')}`);
  console.log('USAGE_ANALYTICS_P0_SMOKE_OK');
} finally {
  await app.close();
  rmSync(userData, { recursive: true, force: true });
}
