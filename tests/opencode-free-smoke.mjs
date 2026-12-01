import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const useDevElectron = process.env.TIDEHAND_APP_EXECUTABLE === 'dev';
const executable = useDevElectron
  ? undefined
  : resolve(process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand');
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-opencode-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-opencode-profile-'));
await mkdir(evidence, { recursive: true });

let desktop;
const errors = [];
try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    ...(executable ? { executablePath: executable } : {}),
    env,
    args: [...(useDevElectron ? ['.'] : []), '--use-mock-keychain', `--tidehand-test-data=${profile}`],
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.waitForFunction(() => !!window.tidehand?.invoke);

  const invoke = async (action, input = {}) => {
    const res = await page.evaluate(([a, b]) => window.tidehand.invoke(a, b), [action, input]);
    assert.equal(res.ok, true, `${action}: ${JSON.stringify(res)}`);
    return res.value;
  };
  const go = async (path) =>
    page.evaluate((p) => {
      location.hash = '/' + p;
    }, path);
  const setLanguage = async (language) =>
    page.evaluate((lang) => {
      const existing = JSON.parse(localStorage.getItem('tidehand.preferences') || '{}');
      localStorage.setItem('tidehand.preferences', JSON.stringify({ ...existing, language: lang }));
      document.documentElement.lang = lang;
      window.tidehand.setPresentation(lang, existing.theme || 'light');
    }, language);
  const setThemeMode = async (mode) => {
    await invoke('appearance.update', { mode });
    const target = mode === 'dark' ? 'dark' : 'light';
    await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, target);
  };
  const setSize = async (width, height) => {
    const win = await desktop.browserWindow(page);
    await win.evaluate((w, [wd, ht]) => w.setSize(wd, ht), [width, height]);
    await page.waitForFunction(([wd]) => Math.abs(innerWidth - wd) <= 8, [width]);
  };
  const shot = async (name, size) => {
    if (size) await setSize(size[0], size[1]);
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // Seed a realistic OpenCode · Free connection + Zen free models
  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };
  const connId = '22222222-2222-4222-8222-222222222288';
  putRecord('model_connections', connId, {
    id: connId,
    version: 1,
    name: 'OpenCode · Free',
    kind: 'opencode',
    presetId: 'opencode',
    authMode: 'free',
    acceptTasks: true,
    accountLabel: 'OpenCode Zen (Free)',
    enabled: true,
    identityEpoch: 1,
    createdAt: Date.now(),
    configuredModels: true,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  const seededModels = [
    { id: 'oc-m1', modelId: 'opencode/beam-free', name: 'Zen · Beam Free', efforts: ['low', 'medium', 'high'] },
    { id: 'oc-m2', modelId: 'opencode/big-pickle', name: 'Zen · Big Pickle', efforts: [] },
    { id: 'oc-m3', modelId: 'opencode/glm-5.3-flash-free', name: 'Zen · GLM-5.3-Flash Free', efforts: ['low', 'high'] },
    {
      id: 'oc-m4',
      modelId: 'opencode/deepseek-v4.1-flash-free',
      name: 'Zen · DeepSeek V4.1 Flash Free',
      efforts: ['low', 'high'],
    },
  ];
  for (const m of seededModels) {
    putRecord('models', m.id, {
      id: m.id,
      connectionId: connId,
      identityEpoch: 1,
      modelId: m.modelId,
      modelKey: `opencode/${m.modelId}`,
      name: m.name,
      source: 'catalog',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: m.efforts,
      price: { input: 0, output: 0 },
    });
  }
  db.close();

  // Verify localOpenCode IPC works cleanly from renderer
  const localCheck = await invoke('models.localOpenCode');
  assert.equal(typeof localCheck.available, 'boolean');

  // 1. Light mode (zh-CN): ProviderWizard shows OpenCode in Official providers
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await go('settings/models');
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke && document.documentElement.lang === 'zh-CN');
  await page.waitForSelector('.provider-management-detail', { timeout: 10_000 });

  await page
    .locator('.model-settings-header button.primary, .section-head button.primary, button.primary')
    .first()
    .click();
  await page.waitForSelector('.provider-wizard', { timeout: 8_000 });
  const ocCard = page.locator('.provider-wizard .provider-card-entry', { hasText: '免费模型 · 免账号' });
  assert.equal(
    await ocCard.count(),
    1,
    'OpenCode (Free models · No account) should appear exactly once in Official providers',
  );
  // Searching "opencode" must not show a duplicate "OpenCode Zen" HTTP card under API & Subscription providers.
  const searchInput = page.locator('.provider-wizard input[type="search"]');
  await searchInput.fill('opencode');
  await page.waitForTimeout(150);
  const dupZenCard = page.locator('.provider-wizard .provider-card-entry', { hasText: 'OpenCode Zen' });
  assert.equal(await dupZenCard.count(), 0, 'Duplicate OpenCode Zen HTTP card must be excluded from ProviderWizard');
  await searchInput.fill('');
  await page.waitForTimeout(150);
  await shot('01-wizard-opencode-light.png', [1360, 860]);

  // 2. Light mode (zh-CN): Click OpenCode -> OpenCodeConnect 3-option picker + privacy disclosure
  await ocCard.click();
  await page.waitForSelector('.provider-connect', { timeout: 8_000 });
  const connectText = await page.locator('.provider-connect').innerText();
  assert.match(connectText, /免账号/u, 'OpenCodeConnect should advertise no-account free models');
  assert.match(connectText, /模型改进|速率限制/u, 'OpenCodeConnect should disclose data retention and rate limits');
  await shot('02-opencode-connect-light.png', [1360, 860]);

  // 3. Dark mode (zh-CN): OpenCodeConnect view
  await setThemeMode('dark');
  await shot('03-opencode-connect-dark.png', [1360, 860]);

  // Close wizard modal
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);

  // 4. Dark mode (zh-CN): Connected OpenCode · Free detail (Models tab with Free chips + Free tier header chip)
  const sidebarEntry = page.locator('.provider-list-item', { hasText: 'OpenCode' }).first();
  if ((await sidebarEntry.count()) > 0) await sidebarEntry.click();
  await page.waitForTimeout(250);
  const modelsTab = page.locator('button, [role="tab"]', { hasText: '模型目录' }).first();
  await modelsTab.click();
  await page.waitForTimeout(250);
  const detailText = await page.locator('.provider-management-detail').innerText();
  assert.match(detailText, /免费体验/u, 'ProviderDetail should show Free tier chip');
  assert.match(detailText, /Zen · Beam Free/u, 'Model catalogue should show OpenCode free models');
  await shot('04-opencode-detail-models-dark.png', [1360, 860]);

  // 5. Light mode (zh-CN): Account tab showing privacy notice + Add OpenCode API key upgrade button
  await setThemeMode('light');
  const accountTab = page.locator('button, [role="tab"]', { hasText: '连接与账号' }).first();
  await accountTab.click();
  await page.waitForTimeout(250);
  const accountText = await page.locator('.provider-management-detail').innerText();
  assert.match(accountText, /填入 OpenCode API Key/u, 'Account tab should offer one-click API key upgrade');
  await shot('05-opencode-detail-account-light.png', [1360, 860]);

  // 6. Click upgrade button -> ConnectionEditor shows OpenCode API key input without requiring Endpoint
  await page.locator('button', { hasText: '填入 OpenCode API Key' }).click();
  await page.waitForSelector('dialog[open]', { timeout: 6_000 });
  const modalText = await page.locator('dialog[open]').last().innerText();
  assert.match(modalText, /OpenCode API key/u, 'ConnectionEditor should label OpenCode API key clearly');
  await shot('06-opencode-upgrade-modal-light.png', [1360, 860]);

  assert.deepEqual(errors, [], `Unexpected renderer page errors: ${errors.join('; ')}`);
  console.log('OPENCODE_FREE_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
