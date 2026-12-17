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

const agyConn = {
  id: 'conn-agy',
  version: 1,
  name: 'Google · Antigravity',
  kind: 'antigravity',
  enabled: true,
  identityEpoch: 1,
  authMode: 'subscription',
  accountLabel: 'Google Antigravity',
  configStatus: 'passed',
  catalogStatus: 'passed',
  authStatus: 'passed',
};
const codexConn = {
  id: 'conn-codex',
  version: 1,
  name: 'OpenAI · Codex',
  kind: 'codex',
  enabled: true,
  identityEpoch: 1,
  authMode: 'subscription',
  accountLabel: 'account@example.test · Plus',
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
store.put(TABLE.connection, agyConn);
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
writeQuota(store, agyConn, {
  observedAt: now,
  credits: false,
  windows: [
    { label: 'Gemini 5h', remaining: 91, minutes: 300, resetsAt: now + 102 * 60_000 },
    { label: 'Gemini 7d', remaining: 41, minutes: 10080, resetsAt: now + (2 * 24 + 21) * 3_600_000 },
    { label: 'Claude/GPT 5h', remaining: 100, minutes: 300 },
    { label: 'Claude/GPT 7d', remaining: 92, minutes: 10080, resetsAt: now + (2 * 24 + 23) * 3_600_000 },
  ],
});
writeQuota(store, codexConn, {
  observedAt: now,
  credits: false,
  windows: [
    { remaining: 94, minutes: 300, resetsAt: now + 193 * 60_000 },
    { remaining: 95, minutes: 10080, resetsAt: now + (5 * 24 + 18) * 3_600_000 },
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
  balances: [{ currency: 'CNY', amount: 19.9 }],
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

    // Verify scope separation (Quotas above Historical Usage & filter strip)
    const quotaRect = document.querySelector('.usage-quota-section')?.getBoundingClientRect();
    const historyRect = document.querySelector('.usage-history-section')?.getBoundingClientRect();
    const quotasAboveHistory = Boolean(quotaRect && historyRect && quotaRect.bottom <= historyRect.top + 1);

    // Verify Option A cross-account track alignment and zero provider name truncation
    const tracks = Array.from(document.querySelectorAll('.usage-quota-window-row .usage-quota-track')).map((el) => {
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), right: Math.round(r.right) };
    });
    const tracksAligned =
      tracks.length >= 6 &&
      tracks.every((t) => Math.abs(t.left - tracks[0].left) <= 1 && Math.abs(t.right - tracks[0].right) <= 1);
    const truncatedNames = Array.from(document.querySelectorAll('.usage-quota-list .usage-quota-name'))
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.textContent);
    const balanceItems = document.querySelectorAll('.usage-balance-strip .usage-balance-item').length;

    return {
      svgShapes,
      heatCells,
      alignedRight,
      overflow,
      quotasAboveHistory,
      tracksAligned,
      trackCount: tracks.length,
      truncatedNames,
      balanceItems,
    };
  });
  console.log('LIGHT_EN_STATS', JSON.stringify(stats));
  assert.ok(stats.svgShapes >= 5, `Expected pure SVG bar chart shapes >= 5, got ${stats.svgShapes}`);
  assert.ok(stats.heatCells >= 180, `Expected heatmap cells >= 180, got ${stats.heatCells}`);
  assert.equal(stats.alignedRight, true, 'Expected heatmap to align to latest dates on right');
  assert.equal(stats.overflow, false, 'Expected zero horizontal overflow at 1280px Light EN');
  assert.equal(stats.quotasAboveHistory, true, 'Expected Account quotas to appear above Usage history filters');
  assert.equal(
    stats.tracksAligned,
    true,
    'Expected all subscription progress bars to share identical left/right edges',
  );
  assert.deepEqual(stats.truncatedNames, [], 'Expected zero truncated subscription provider names');
  assert.equal(stats.balanceItems, 2, 'Expected DeepSeek and OpenRouter in compact horizontal balance strip');

  await win.screenshot({ path: join(evidenceDir, 'usage-light-en.png') });

  // Open Manage modal in Light mode and assert zero clipping of close button or setting rows
  await win.locator('button.usage-manage-btn').click();
  await win.waitForSelector('dialog.usage-manage-modal[open]', { timeout: 5_000 });
  await win.waitForTimeout(300);
  const lightModalCheck = await win.evaluate(() => {
    const dialog = document.querySelector('dialog.usage-manage-modal');
    const body = dialog?.querySelector('.dialog-body');
    const closeBtn = dialog?.querySelector('header .icon-button');
    if (!dialog || !body || !closeBtn) return { ok: false, reason: 'missing elements' };
    const dRect = dialog.getBoundingClientRect();
    const bRect = body.getBoundingClientRect();
    const cRect = closeBtn.getBoundingClientRect();
    const clippedControls = Array.from(dialog.querySelectorAll('.setting-row > :last-child'))
      .filter((el) => el.getBoundingClientRect().right > dRect.right - 1)
      .map((el) => el.textContent?.trim());
    return {
      ok:
        bRect.width <= dRect.width + 1 &&
        cRect.right <= dRect.right - 4 &&
        dialog.scrollWidth <= dialog.clientWidth + 1 &&
        clippedControls.length === 0,
      dialogWidth: Math.round(dRect.width),
      bodyWidth: Math.round(bRect.width),
      clippedControls,
    };
  });
  console.log('LIGHT_MODAL_CHECK', JSON.stringify(lightModalCheck));
  assert.equal(lightModalCheck.ok, true, `Expected Light Manage modal unclipped: ${JSON.stringify(lightModalCheck)}`);
  await win.screenshot({ path: join(evidenceDir, 'usage-light-modal.png') });
  await win.locator('dialog.usage-manage-modal header .icon-button').click();
  await win.waitForTimeout(220);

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

  // Open Manage modal in Dark + Simplified Chinese and assert zero clipping
  await win.locator('button.usage-manage-btn').click();
  await win.waitForSelector('dialog.usage-manage-modal[open]', { timeout: 5_000 });
  await win.waitForTimeout(300);
  const darkModalCheck = await win.evaluate(() => {
    const dialog = document.querySelector('dialog.usage-manage-modal');
    const closeBtn = dialog?.querySelector('header .icon-button');
    if (!dialog || !closeBtn) return { ok: false };
    const dRect = dialog.getBoundingClientRect();
    const cRect = closeBtn.getBoundingClientRect();
    const clippedControls = Array.from(dialog.querySelectorAll('.setting-row > :last-child'))
      .filter((el) => el.getBoundingClientRect().right > dRect.right - 1)
      .map((el) => el.textContent?.trim());
    return {
      ok:
        cRect.right <= dRect.right - 4 && dialog.scrollWidth <= dialog.clientWidth + 1 && clippedControls.length === 0,
      dialogWidth: Math.round(dRect.width),
      clippedControls,
    };
  });
  console.log('DARK_MODAL_CHECK', JSON.stringify(darkModalCheck));
  assert.equal(darkModalCheck.ok, true, `Expected Dark Manage modal unclipped: ${JSON.stringify(darkModalCheck)}`);
  await win.screenshot({ path: join(evidenceDir, 'usage-dark-zh-modal.png') });
  await win.locator('dialog.usage-manage-modal header .icon-button').click();
  await win.waitForTimeout(220);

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

  // Medium 960px desktop (sidebar expanded) container-query check: zero clipping on pct/reset columns
  await win.evaluate(() => {
    location.hash = '#/settings/usage';
  });
  await win.setViewportSize({ width: 960, height: 860 });
  await win.waitForSelector('.usage-quota-list', { timeout: 8_000 });
  await win.locator('.usage-quota-section').scrollIntoViewIfNeeded();
  await win.waitForTimeout(350);
  const w960Check = await win.evaluate(() => {
    const list = document.querySelector('.usage-quota-list');
    if (!list) return { ok: false, reason: 'missing .usage-quota-list' };
    const listRect = list.getBoundingClientRect();
    const clipped = [];
    for (const row of document.querySelectorAll('.usage-quota-window-row')) {
      for (const sel of ['.usage-quota-pct', '.usage-quota-reset']) {
        const el = row.querySelector(sel);
        if (!el?.textContent?.trim()) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.right > listRect.right - 8) {
          clipped.push({
            sel,
            text: el.textContent.trim(),
            right: Math.round(r.right),
            listRight: Math.round(listRect.right),
          });
        }
      }
    }
    return { ok: clipped.length === 0, listWidth: Math.round(listRect.width), clipped };
  });
  console.log('MEDIUM_960_CHECK', JSON.stringify(w960Check));
  assert.equal(w960Check.ok, true, `Expected 960px quota rows unclipped: ${JSON.stringify(w960Check)}`);
  await win.screenshot({ path: join(evidenceDir, 'usage-w960.png') });

  // Narrow 420px check (including flush-right 100% alignment + narrow Manage modal alignment)
  await win.setViewportSize({ width: 420, height: 840 });
  await win.waitForSelector('.usage-hero-stage', { timeout: 8_000 });
  await win.locator('.usage-quota-section').scrollIntoViewIfNeeded();
  await win.waitForTimeout(350);
  const narrowCheck = await win.evaluate(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 2;
    const rows = Array.from(document.querySelectorAll('.usage-quota-window-row'));
    const fullRow = rows.find((r) => r.querySelector('.usage-quota-pct')?.textContent?.trim() === '100%');
    const trackRect = fullRow?.querySelector('.usage-quota-track')?.getBoundingClientRect();
    const pctRect = fullRow?.querySelector('.usage-quota-pct')?.getBoundingClientRect();
    const pctAlignedFlush = Boolean(trackRect && pctRect && Math.abs(pctRect.right - trackRect.right) <= 2);
    return { overflow, pctAlignedFlush };
  });
  console.log('NARROW_420_CHECK', JSON.stringify(narrowCheck));
  assert.equal(narrowCheck.overflow, false, 'Expected zero horizontal overflow at 420px narrow width');
  assert.equal(
    narrowCheck.pctAlignedFlush,
    true,
    'Expected 100% row without reset text to align flush with track right edge',
  );
  await win.screenshot({ path: join(evidenceDir, 'usage-narrow-420.png') });

  // Open Manage modal at 420px and assert zero clipping + consistent start alignment
  await win.locator('button.usage-manage-btn').click();
  await win.waitForSelector('dialog.usage-manage-modal[open]', { timeout: 5_000 });
  await win.waitForTimeout(300);
  const narrowModalCheck = await win.evaluate(() => {
    const dialog = document.querySelector('dialog.usage-manage-modal');
    const closeBtn = dialog?.querySelector('header .icon-button');
    if (!dialog || !closeBtn) return { ok: false };
    const dRect = dialog.getBoundingClientRect();
    const cRect = closeBtn.getBoundingClientRect();
    const controls = Array.from(dialog.querySelectorAll('.setting-row > :last-child')).map((el) => ({
      left: Math.round(el.getBoundingClientRect().left),
      right: Math.round(el.getBoundingClientRect().right),
    }));
    const leftBaseline = controls[0]?.left ?? 0;
    const alignedStart = controls.every((c) => Math.abs(c.left - leftBaseline) <= 2);
    const unclipped = controls.every((c) => c.right <= dRect.right - 1);
    return {
      ok: cRect.right <= dRect.right - 4 && dialog.scrollWidth <= dialog.clientWidth + 1 && alignedStart && unclipped,
      dialogWidth: Math.round(dRect.width),
      alignedStart,
      unclipped,
    };
  });
  console.log('NARROW_420_MODAL_CHECK', JSON.stringify(narrowModalCheck));
  assert.equal(
    narrowModalCheck.ok,
    true,
    `Expected 420px Manage modal unclipped and start-aligned: ${JSON.stringify(narrowModalCheck)}`,
  );
  await win.screenshot({ path: join(evidenceDir, 'usage-narrow-420-modal.png') });
  await win.locator('dialog.usage-manage-modal header .icon-button').click();
  await win.waitForTimeout(220);

  // Light + Simplified Chinese check (directly comparable to user-reported Chinese Light UI)
  await win.setViewportSize({ width: 1280, height: 860 });
  await win.evaluate(async () => {
    const cur = await window.tidehand.invoke('appearance.get');
    const ver = cur.ok ? cur.value.preference.version : 3;
    await window.tidehand.invoke('appearance.update', {
      expectedVersion: ver,
      patch: { mode: 'light', themeId: 'stone' },
    });
    localStorage.setItem('tidehand.preferences', JSON.stringify({ language: 'zh-CN', theme: 'light' }));
  });
  await win.reload();
  await win.waitForSelector('.usage-hero-stage', { timeout: 10_000 });
  await win.waitForTimeout(400);
  await win.screenshot({ path: join(evidenceDir, 'usage-light-zh.png') });
  await win.locator('button.usage-manage-btn').click();
  await win.waitForSelector('dialog.usage-manage-modal[open]', { timeout: 5_000 });
  await win.waitForTimeout(300);
  await win.screenshot({ path: join(evidenceDir, 'usage-light-zh-modal.png') });
  await win.locator('dialog.usage-manage-modal header .icon-button').click();
  await win.waitForTimeout(220);

  // High Contrast light check
  await win.evaluate(async () => {
    const cur = await window.tidehand.invoke('appearance.get');
    const ver = cur.ok ? cur.value.preference.version : 4;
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
