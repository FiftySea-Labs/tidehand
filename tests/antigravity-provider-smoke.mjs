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
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-antigravity-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-antigravity-profile-'));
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

  // Seed a realistic connected Antigravity Google subscription connection + models
  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };
  const connId = '11111111-1111-4111-8111-111111111199';
  putRecord('model_connections', connId, {
    id: connId,
    version: 1,
    name: 'Google · Antigravity',
    kind: 'antigravity',
    authMode: 'subscription',
    poolMode: 'pooled',
    acceptTasks: true,
    accountLabel: 'alex@example.com · Google AI Ultra',
    accountFingerprint: 'demo-antigravity-fingerprint',
    enabled: true,
    identityEpoch: 1,
    createdAt: Date.now(),
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  const seededModels = [
    {
      id: 'agy-m1',
      modelId: 'gemini-3-pro-high',
      name: 'Gemini 3 Pro (High)',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high'],
    },
    {
      id: 'agy-m2',
      modelId: 'gemini-3-flash',
      name: 'Gemini 3 Flash',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high'],
    },
    {
      id: 'agy-m3',
      modelId: 'claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6 (Antigravity)',
      contextWindow: 1_000_000,
      efforts: ['low', 'medium', 'high'],
    },
  ];
  for (const m of seededModels) {
    putRecord('models', m.id, {
      id: m.id,
      connectionId: connId,
      identityEpoch: 1,
      modelId: m.modelId,
      modelKey: `antigravity/${m.modelId}`,
      name: m.name,
      source: 'catalog',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: m.efforts,
      contextWindow: m.contextWindow,
    });
  }
  // Seed grouped Antigravity quota from official `agy -p /usage` format, an API-key Antigravity
  // connection (must hide quota), and a Codex connection with quota.
  const now = Date.now();
  putRecord('model_connection_quota', `${connId}:1`, {
    id: `${connId}:1`,
    quota: {
      observedAt: now,
      credits: false,
      windows: [
        { label: 'Gemini 5h', remaining: 97, minutes: 300, resetsAt: now + 4 * 3_600_000 },
        { label: 'Gemini 7d', remaining: 86, minutes: 10_080, resetsAt: now + 5 * 86_400_000 },
        { label: 'Claude/GPT 5h', remaining: 100, minutes: 300 },
        { label: 'Claude/GPT 7d', remaining: 100, minutes: 10_080 },
      ],
    },
  });
  const agyApiConnId = '11111111-1111-4111-8111-111111111197';
  putRecord('model_connections', agyApiConnId, {
    id: agyApiConnId,
    version: 1,
    name: 'Google · Antigravity (API Key)',
    kind: 'antigravity',
    authMode: 'api-key',
    enabled: true,
    identityEpoch: 1,
    createdAt: now - 12_000,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  const codexConnId = '11111111-1111-4111-8111-111111111198';
  putRecord('model_connections', codexConnId, {
    id: codexConnId,
    version: 1,
    name: 'OpenAI · Codex',
    kind: 'codex',
    authMode: 'subscription',
    poolMode: 'pooled',
    acceptTasks: true,
    accountLabel: 'codex@example.com',
    accountFingerprint: 'demo-codex-fingerprint',
    enabled: true,
    identityEpoch: 1,
    createdAt: now - 10_000,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  putRecord('model_connection_quota', `${codexConnId}:1`, {
    id: `${codexConnId}:1`,
    quota: {
      observedAt: now,
      credits: false,
      windows: [{ remaining: 76, minutes: 300, resetsAt: now + 2 * 3_600_000 }],
    },
  });
  db.close();

  // Verify localAntigravity handler works cleanly from renderer
  const localCheck = await invoke('models.localAntigravity');
  assert.equal(typeof localCheck.available, 'boolean');

  // 1. Light mode: Open Settings -> Models & Providers -> Add Connection -> Official providers shows Antigravity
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
  const agyCard = page.locator('.provider-wizard .provider-card-entry', { hasText: 'Antigravity' });
  assert.equal(await agyCard.count(), 1, 'Antigravity should appear in Official providers');
  await shot('01-provider-wizard-antigravity-light.png', [1360, 860]);

  // 2. Light mode: Click Antigravity -> 3 clean connection options (no manual CLI path input)
  await agyCard.click();
  await page.waitForSelector('.provider-connect .connect-option', { timeout: 8_000 });
  assert.equal(await page.locator('.provider-connect .connect-option').count(), 3);
  await shot('02-antigravity-connect-light.png', [1360, 860]);

  // Close wizard
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // 3. Dark mode: Antigravity subscription detail view shows grouped quota & Refresh quota button
  await setThemeMode('dark');
  await setLanguage('zh-CN');
  await go('settings/models');
  await page.reload();
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark' && document.documentElement.lang === 'zh-CN',
  );
  await page.waitForSelector('.provider-management-detail', { timeout: 10_000 });
  await page
    .locator('.provider-management-link', { hasText: 'Google · Antigravity', hasNotText: 'API Key' })
    .first()
    .click();
  await page.waitForTimeout(250);
  const detailText = await page.locator('.provider-management-detail').innerText();
  assert.ok(detailText.includes('剩余额度'), 'Antigravity subscription detail view should display Remaining quota');
  assert.ok(
    detailText.includes('刷新额度'),
    'Antigravity subscription detail view should display Refresh quota button',
  );
  assert.ok(detailText.includes('Gemini 5h'), 'Antigravity detail view should show Gemini 5h window label');
  assert.ok(detailText.includes('Claude/GPT 7d'), 'Antigravity detail view should show Claude/GPT 7d window label');
  await shot('03-antigravity-detail-dark.png', [1360, 860]);

  // 3b. API-key Antigravity detail view must NOT display quota section
  await page.locator('.provider-management-link', { hasText: 'Google · Antigravity (API Key)' }).click();
  await page.waitForTimeout(200);
  const apiDetailText = await page.locator('.provider-management-detail').innerText();
  assert.equal(
    apiDetailText.includes('剩余额度'),
    false,
    'Antigravity API-key detail view must NOT display Remaining quota',
  );
  assert.equal(
    apiDetailText.includes('刷新额度'),
    false,
    'Antigravity API-key detail view must NOT display Refresh quota button',
  );

  // Return to subscription Antigravity for catalog tab check
  await page
    .locator('.provider-management-link', { hasText: 'Google · Antigravity', hasNotText: 'API Key' })
    .first()
    .click();
  await page.waitForTimeout(200);

  // 4. Dark mode: Antigravity Model catalogue tab
  await page.getByRole('tab', { name: /模型目录/ }).click();
  await page.getByText('Gemini 3 Pro (High)').waitFor({ timeout: 8_000 });
  await shot('04-antigravity-catalog-dark.png', [1360, 860]);

  // 5. Light & Dark mode: Settings -> Usage & analytics shows Codex and subscription Antigravity grouped quotas (not API-key)
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await go('settings/usage');
  await page.reload();
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'light' && document.documentElement.lang === 'zh-CN',
  );
  await page.waitForSelector('.usage-quota-section', { timeout: 10_000 });
  await page.waitForTimeout(350);
  const quotaTextLight = await page.locator('.usage-quota-section').innerText();
  assert.ok(quotaTextLight.includes('OpenAI · Codex'), 'Codex quota row should remain visible');
  assert.ok(quotaTextLight.includes('Google · Antigravity'), 'Antigravity subscription quota row should be visible');
  assert.ok(quotaTextLight.includes('Gemini 5h'), 'Antigravity Gemini 5h window should be visible');
  assert.ok(quotaTextLight.includes('Gemini 7d'), 'Antigravity Gemini 7d window should be visible');
  assert.ok(quotaTextLight.includes('Claude/GPT 5h'), 'Antigravity Claude/GPT 5h window should be visible');
  assert.equal(
    quotaTextLight.includes('API Key'),
    false,
    'Antigravity API-key connection must NOT appear in Account quotas',
  );
  assert.equal(quotaTextLight.includes('额度刷新失败'), false, 'Quota refresh failure must NOT appear');
  await shot('05-usage-quotas-antigravity-light.png', [1360, 860]);

  await setThemeMode('dark');
  await page.waitForTimeout(300);
  await shot('06-usage-quotas-antigravity-dark.png', [1360, 860]);

  assert.deepEqual(errors, [], `Renderer errors: ${errors.join('; ')}`);
  console.log('Antigravity provider smoke passed. Evidence:', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
