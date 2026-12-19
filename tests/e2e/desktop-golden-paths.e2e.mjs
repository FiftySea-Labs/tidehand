#!/usr/bin/env node
/**
 * Converged 6-journey Desktop Electron Golden Path E2E suite.
 *
 * Runs against built `out/main/index.cjs` by default (fast local/CI verification)
 * or against the packaged `dist/` bundle when `--packaged` or `TIDEHAND_APP_EXECUTABLE` is set.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchElectronApp, startFakeOpenAiServer } from './electron-harness.mjs';

async function effectiveAppRegionAt(page, x, y) {
  return page.evaluate(
    ([px, py]) => {
      let region = 'none';
      const visit = (node) => {
        if (!(node instanceof Element)) return;
        const style = getComputedStyle(node);
        if (style.display === 'none') return;
        if (style.visibility !== 'hidden') {
          const rect = node.getBoundingClientRect();
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            px >= rect.left &&
            px <= rect.right &&
            py >= rect.top &&
            py <= rect.bottom
          ) {
            const val = (
              style.getPropertyValue('-webkit-app-region') ||
              style.getPropertyValue('app-region') ||
              ''
            ).trim();
            if (val === 'drag' || val === 'no-drag') region = val;
          }
        }
        for (const child of node.children) visit(child);
      };
      visit(document.body);
      return region;
    },
    [x, y],
  );
}

const profileDir = await mkdtemp(join(tmpdir(), 'tidehand-golden-e2e-'));
const provider = await startFakeOpenAiServer();
let session;
const passed = [];

try {
  // E2E-01: Cold launch, preload isolation, IPC unknown-action guard, and sidebar toggle hit-test (expanded & collapsed)
  session = await launchElectronApp({ profileDir });
  assert.equal(await session.page.evaluate(() => typeof window.require), 'undefined', 'Context isolation must hold');
  const unknown = await session.invokeRaw('e2e.nonexistentAction', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error?.code, 'ACTION_UNAVAILABLE');

  const toggle = session.page.locator('.workspace-sidebar-toggle');
  await toggle.waitFor({ state: 'visible', timeout: 10_000 });
  if (process.platform === 'darwin') {
    await session.page.locator('.first-visit').waitFor();
    await toggle.click();
    await session.page.locator('.app-shell:not(.sidebar-collapsed)').waitFor();
    await session.page.waitForFunction(
      () => document.querySelector('.workspace-sidebar-toggle').getBoundingClientRect().left > 200,
    );
  }
  const expandedRect = await toggle.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      transform: getComputedStyle(el).transform,
    };
  });
  assert.equal(expandedRect.transform, 'none', 'Sidebar toggle must animate via layout coordinates, not transform');
  assert.equal(await effectiveAppRegionAt(session.page, expandedRect.cx, expandedRect.cy), 'no-drag');

  // Collapse sidebar and verify layout-coordinate relocation stays transform-free and no-drag.
  await toggle.click();
  await session.page.waitForFunction(
    (beforeLeft) => {
      const el = document.querySelector('.workspace-sidebar-toggle');
      return Boolean(el && Math.abs(el.getBoundingClientRect().left - beforeLeft) > 40);
    },
    expandedRect.left,
    { timeout: 5_000 },
  );
  await session.page.waitForTimeout(300);
  const collapsedRect = await toggle.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      transform: getComputedStyle(el).transform,
    };
  });
  assert.equal(collapsedRect.transform, 'none', 'Collapsed sidebar toggle must not use CSS transform');
  assert.equal(await effectiveAppRegionAt(session.page, collapsedRect.cx, collapsedRect.cy), 'no-drag');

  // Re-expand sidebar before continuing.
  await toggle.click();
  await session.page.waitForFunction(
    (beforeLeft) => {
      const el = document.querySelector('.workspace-sidebar-toggle');
      return Boolean(el && Math.abs(el.getBoundingClientRect().left - beforeLeft) < 10);
    },
    expandedRect.left,
    { timeout: 5_000 },
  );
  passed.push('E2E-01: cold launch, preload isolation, and expanded/collapsed sidebar no-drag geometry');

  // E2E-02: Wire deterministic local OpenAI-compatible SSE server, create BOT, and complete a real streamed chat turn
  const fixtureConn = await session.invoke('models.saveConnection', {
    kind: 'pi',
    name: 'E2E Local Fixture',
    baseUrl: provider.baseUrl,
    apiKey: 'e2e-fixture-key',
  });
  await session.invoke('models.saveManualModel', {
    connectionId: fixtureConn.id,
    modelId: 'e2e-fixture-model',
    name: 'E2E Fixture Model',
  });
  await session.invoke('models.test', {
    connectionId: fixtureConn.id,
    modelId: 'e2e-fixture-model',
  });
  await session.invoke('models.setDefault', {
    selection: { kind: 'direct', connectionId: fixtureConn.id, modelId: 'e2e-fixture-model' },
  });

  // Create BOT via the real desktop UI modal and complete a streamed turn against the fake OpenAI SSE server.
  await session.page.getByRole('button', { name: 'New', exact: true }).click();
  const botDialog = session.page.getByRole('dialog');
  await botDialog.getByRole('button', { name: 'New BOT', exact: true }).click();
  await botDialog.getByLabel('Name', { exact: true }).fill('Golden E2E Bot');
  await botDialog.getByLabel('Summary', { exact: true }).fill('Verifies end-to-end desktop durability.');
  await botDialog.getByRole('button', { name: 'Save', exact: true }).click();
  await botDialog.waitFor({ state: 'hidden', timeout: 10_000 });

  const botList = await session.invoke('bots.list');
  const bot = botList.find((item) => item.name === 'Golden E2E Bot');
  assert.ok(bot?.id, 'Created BOT must appear in bots.list');

  const composer = session.page.getByRole('textbox', { name: /write a message/i });
  await composer.waitFor({ state: 'visible', timeout: 10_000 });
  await composer.fill('Ping E2E fixture');
  await session.page.getByRole('button', { name: 'Send message', exact: true }).click();
  await session.page
    .locator('#main-content')
    .getByText('E2E fixture reply.', { exact: true })
    .waitFor({ timeout: 25_000 });
  assert.ok(provider.requests.length >= 1, 'Expected fake OpenAI server to receive at least one streaming request');
  assert.equal(
    JSON.stringify(provider.requests).includes('Ping E2E fixture'),
    true,
    'Fake OpenAI server must receive the user prompt sent from the Electron composer',
  );
  passed.push('E2E-02: BOT creation via UI, local OpenAI SSE streaming turn, and rendered transcript');

  // E2E-03: Visual Flow DAG creation & pure layout persistence without semantic version bump
  const flow = await session.invoke('flows.save', {
    name: 'Golden E2E Flow',
    goal: 'Validate canvas and version-stable layout save.',
    output: 'Markdown summary.',
    executionMode: 'dag',
    steps: [
      { id: 'step-1', kind: 'instruction', title: 'Collect', instruction: 'Collect data' },
      { id: 'step-2', kind: 'instruction', title: 'Summarize', instruction: 'Summarize data' },
    ],
    edges: [{ id: 'e1', from: 'step-1', to: 'step-2' }],
  });
  const savedLayout = await session.invoke('flows.saveLayout', {
    flowId: flow.id,
    positions: { 'step-1': { x: 100, y: 120 }, 'step-2': { x: 400, y: 120 } },
    layout: { viewport: { x: 0, y: 0, scale: 1 } },
  });
  assert.equal(savedLayout.version, flow.version, 'Pure layout save must not bump Flow semantic version');
  const loadedFlow = await session.invoke('flows.get', { id: flow.id });
  assert.deepEqual(
    loadedFlow.steps.find((s) => s.id === 'step-1')?.position,
    { x: 100, y: 120 },
    'step-1 coordinates must persist in flows.get',
  );
  assert.deepEqual(
    loadedFlow.steps.find((s) => s.id === 'step-2')?.position,
    { x: 400, y: 120 },
    'step-2 coordinates must persist in flows.get',
  );
  // Reload renderer cache after direct IPC Flow creation so the Flow canvas hydrates from host SQLite.
  await session.navigate(`flows/${flow.id}`);
  await session.page.reload({ waitUntil: 'domcontentloaded' });
  await session.page.waitForFunction(() => Boolean(window.tidehand?.invoke), undefined, { timeout: 15_000 });
  await session.page.getByText('Collect', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 });
  passed.push('E2E-03: Visual Flow DAG, canvas DOM render, & version-stable layout coordinates');

  // E2E-04: Unified Inbox navigation and snapshot contract
  const inbox = await session.invoke('inbox.snapshot');
  assert.ok(Array.isArray(inbox.items));
  await session.navigate('inbox');
  await session.page.locator('.uinbox-title-group').waitFor({ state: 'visible', timeout: 10_000 });
  passed.push('E2E-04: Unified Inbox snapshot & rendered inbox view');

  // E2E-05: Settings Dark mode + Simplified Chinese (搭把手) live switch and narrow-width overflow check
  await session.navigate('settings/general');
  await session.page.locator('.settings-nav').waitFor({ state: 'visible', timeout: 10_000 });
  await session.invoke('appearance.update', { patch: { mode: 'dark' } });
  await session.invoke('settings.setLanguage', { language: 'zh-CN' });
  await session.page.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手',
    undefined,
    { timeout: 10_000 },
  );
  const win = await session.app.browserWindow(session.page);
  await win.evaluate((browserWin) => browserWin.setSize(720, 820));
  await session.page.waitForFunction(() => Math.abs(window.innerWidth - 720) <= 4, undefined, { timeout: 8_000 });
  const hasOverflow = await session.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(hasOverflow, false, 'Narrow 720px settings view must not horizontally overflow');
  passed.push('E2E-05: Dark mode + zh-CN (搭把手) live switch & narrow-width zero overflow');

  // E2E-06: Clean app restart preserves BOT transcript, Flow layout, theme, and language with zero page errors
  assert.deepEqual(
    session.pageErrors,
    [],
    `Unexpected page errors before restart: ${JSON.stringify(session.pageErrors)}`,
  );
  await session.close({ removeProfile: false });
  session = undefined;

  session = await launchElectronApp({ profileDir });
  await session.page.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手',
    undefined,
    { timeout: 10_000 },
  );
  const reloadedBots = await session.invoke('bots.list');
  const reloadedFlows = await session.invoke('flows.list');
  assert.equal(
    reloadedBots.some((b) => b.id === bot.id),
    true,
    'BOT must survive Electron restart',
  );
  assert.equal(
    reloadedFlows.some((f) => f.id === flow.id),
    true,
    'Flow must survive Electron restart',
  );
  const reloadedFlow = await session.invoke('flows.get', { id: flow.id });
  assert.deepEqual(
    reloadedFlow.steps.find((s) => s.id === 'step-1')?.position,
    { x: 100, y: 120 },
    'Flow step-1 coordinates must survive Electron restart',
  );
  assert.deepEqual(
    reloadedFlow.steps.find((s) => s.id === 'step-2')?.position,
    { x: 400, y: 120 },
    'Flow step-2 coordinates must survive Electron restart',
  );
  await session.navigate(`bots/${bot.id}`);
  await session.page
    .locator('#main-content')
    .getByText('E2E fixture reply.', { exact: true })
    .waitFor({ timeout: 15_000 });
  assert.deepEqual(
    session.pageErrors,
    [],
    `Unexpected page errors after restart: ${JSON.stringify(session.pageErrors)}`,
  );
  passed.push('E2E-06: Electron restart durability (transcript + flow layout + theme) with zero page errors');

  console.log(
    JSON.stringify({ ok: true, mode: session.mode, passed, providerRequests: provider.requests.length }, null, 2),
  );
} catch (err) {
  if (session) {
    const screenshotPath = await session.capture('golden-e2e-failure.png').catch(() => undefined);
    if (screenshotPath) {
      console.error(`Failure screenshot saved to: ${screenshotPath}`);
    }
  }
  console.error('Desktop Golden Path E2E FAILED:', err);
  process.exitCode = 1;
} finally {
  if (session) await session.close({ removeProfile: false }).catch(() => {});
  await provider.close();
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}
