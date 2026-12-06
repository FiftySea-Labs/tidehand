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
  // E2E-01: Cold launch, preload isolation, IPC unknown-action guard, and sidebar toggle hit-test
  session = await launchElectronApp({ profileDir });
  assert.equal(await session.page.evaluate(() => typeof window.require), 'undefined', 'Context isolation must hold');
  const unknown = await session.invokeRaw('e2e.nonexistentAction', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error?.code, 'ACTION_UNAVAILABLE');

  const toggle = session.page.locator('.workspace-sidebar-toggle');
  await toggle.waitFor({ state: 'visible', timeout: 10_000 });
  const toggleRect = await toggle.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, transform: getComputedStyle(el).transform };
  });
  assert.equal(toggleRect.transform, 'none', 'Sidebar toggle must animate via layout coordinates, not transform');
  assert.equal(await effectiveAppRegionAt(session.page, toggleRect.cx, toggleRect.cy), 'no-drag');
  passed.push('E2E-01: cold launch, preload isolation, and sidebar no-drag geometry');

  // E2E-02: Create BOT via real IPC and verify persistence across app restart
  const bot = await session.invoke('bots.save', {
    name: 'Golden E2E Bot',
    role: 'Verifies end-to-end desktop durability.',
  });
  assert.ok(bot.id);
  const botList = await session.invoke('bots.list');
  assert.equal(
    botList.some((item) => item.id === bot.id),
    true,
  );
  passed.push('E2E-02: BOT creation and IPC state wiring');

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
  await session.navigate(`flows/${flow.id}`);
  await session.page.waitForFunction(() => location.hash.includes('/flows/'));
  passed.push('E2E-03: Visual Flow DAG & version-stable layout save');

  // E2E-04: Unified Inbox navigation and snapshot contract
  const inbox = await session.invoke('inbox.snapshot');
  assert.ok(Array.isArray(inbox.items));
  await session.navigate('inbox');
  await session.page.waitForFunction(() => location.hash.includes('/inbox'));
  passed.push('E2E-04: Unified Inbox snapshot & route navigation');

  // E2E-05: Settings Dark mode + Simplified Chinese (搭把手) live switch and narrow-width overflow check
  await session.navigate('settings/general');
  await session.page.waitForFunction(() => location.hash.includes('/settings'));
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

  // E2E-06: Clean app restart preserves BOT, Flow, theme, and language with zero page errors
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
  assert.deepEqual(
    session.pageErrors,
    [],
    `Unexpected page errors after restart: ${JSON.stringify(session.pageErrors)}`,
  );
  passed.push('E2E-06: Electron restart durability with zero page errors');

  console.log(JSON.stringify({ ok: true, mode: session.mode, passed, providerBaseUrl: provider.baseUrl }, null, 2));
} catch (err) {
  if (session) {
    await session.capture('golden-e2e-failure.png').catch(() => {});
  }
  console.error('Desktop Golden Path E2E FAILED:', err);
  process.exitCode = 1;
} finally {
  if (session) await session.close({ removeProfile: false }).catch(() => {});
  await provider.close();
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}
