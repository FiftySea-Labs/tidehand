import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';
import { resolvePackagedAppExecutable } from './e2e/resolve-app.mjs';

const useDevElectron = process.env.TIDEHAND_APP_EXECUTABLE === 'dev';
const executable = useDevElectron ? undefined : resolvePackagedAppExecutable();
const evidence =
  process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-onboarding-phase3-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-onboarding-phase3-profile-'));
await mkdir(evidence, { recursive: true });

let desktop;
const errors = [];
try {
  const env = { ...process.env };
  Object.assign(env, {
    HOME: profile,
    CODEX_HOME: join(profile, '.codex'),
    CLAUDE_CONFIG_DIR: join(profile, '.claude'),
    XDG_CONFIG_HOME: join(profile, '.config'),
    XDG_DATA_HOME: join(profile, '.local', 'share'),
    TIDEHAND_TELEMETRY_DISABLED: '1',
  });
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    ...(executable ? { executablePath: executable } : {}),
    env,
    args: [...(useDevElectron ? ['.'] : []), '--use-mock-keychain', `--tidehand-test-data=${profile}`],
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (err) => errors.push(err.message));
  await page.waitForFunction(() => !!window.tidehand?.invoke);

  const invoke = async (action, input = {}) => {
    const res = await page.evaluate(([a, b]) => window.tidehand.invoke(a, b), [action, input]);
    assert.equal(res.ok, true, `${action}: ${JSON.stringify(res)}`);
    return res.value;
  };

  const setLanguage = async (language) => {
    await invoke('settings.setLanguage', { language });
    await page.evaluate((lang) => {
      const existing = JSON.parse(localStorage.getItem('tidehand.preferences') || '{}');
      localStorage.setItem('tidehand.preferences', JSON.stringify({ ...existing, language: lang }));
      document.documentElement.lang = lang;
      window.tidehand.setPresentation(lang, existing.theme || 'light');
    }, language);
    await page.reload();
    await page.waitForFunction(() => !!window.tidehand?.invoke);
  };

  const mac = process.platform === 'darwin';
  async function openModelOptions(section) {
    if (mac) {
      if (!(await page.locator('.first-model').count())) await page.locator('.first-picker').click();
      if (await page.locator('.first-choices').count()) await page.locator('.first-model button').first().click();
      await page
        .getByRole('button', {
          name:
            section === 'accounts' ? /使用已有订阅|Use a subscription/ : /API Key 或其他方式|API key or other options/,
        })
        .click();
    } else if (!(await page.locator('.onboarding-connect-panel').count())) {
      await page.locator('.onboarding-choice-option').nth(1).click();
    }
    await page.locator('.onboarding-connect-panel').waitFor();
  }
  const setThemeMode = async (mode) => {
    await invoke('appearance.update', { mode });
    const target = mode === 'dark' ? 'dark' : 'light';
    await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, target);
  };

  const setSize = async (width, height) => {
    const win = await desktop.browserWindow(page);
    await win.evaluate((w, [wd, ht]) => w.setSize(wd, ht), [width, height]);
    await page.waitForFunction(([wd]) => Math.abs(innerWidth - wd) <= 12, [width]);
  };

  const assertNoOverflowAndNoLeak = async (label, forbiddenSecret = '') => {
    const check = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      text: document.body.textContent || '',
    }));
    assert.ok(
      check.scrollWidth <= check.innerWidth + 2,
      `${label}: horizontal overflow (${check.scrollWidth} > ${check.innerWidth})`,
    );
    if (forbiddenSecret) {
      assert.equal(check.text.includes(forbiddenSecret), false, `${label}: raw setup-token leaked into DOM!`);
    }
  };

  const shot = async (name, size, forbiddenSecret = '') => {
    if (size) await setSize(size[0], size[1]);
    await page.waitForTimeout(350);
    await assertNoOverflowAndNoLeak(name, forbiddenSecret);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // 1. Verify shared 30s probe cache RPCs succeed cleanly on fresh host
  await invoke('onboarding.probe', { language: 'zh-CN' });
  const guidance = await invoke('models.cloudGuidance', {});
  assert.ok(guidance && typeof guidance.localServices === 'object');

  // 2. Open ProviderWizard -> Anthropic -> verify ClaudeConnect + collapsible setup-token disclosure (Light zh-CN)
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await openModelOptions('other');
  await page.locator('.onboarding-connect-row').filter({ hasText: 'DeepSeek' }).first().click();
  // Rec #5 direct-preset jump opens DeepSeek directly; navigate back to directory to pick Anthropic.
  await page
    .locator('dialog[open] .back, dialog[open] button')
    .filter({ hasText: /返回|Back/ })
    .first()
    .click();
  await page.locator('dialog[open] input[type="search"]').fill('Anthropic');
  await page.locator('dialog[open] .wizard-item, dialog[open] button').filter({ hasText: 'Anthropic' }).first().click();
  await page.locator('.provider-connect .onboarding-advanced-toggle').waitFor();
  await page.locator('.provider-connect .onboarding-advanced-toggle').click();
  await page.locator('.onboarding-code-pill').waitFor();
  await shot('01-claude-setup-token-light-zh.png', [1280, 860]);

  // 3. Switch to Dark mode (EN) and verify visual contrast + alignment + submit setup-token live!
  await setThemeMode('dark');
  await setLanguage('en');
  await openModelOptions('accounts');
  await page
    .locator('.onboarding-connect-row')
    .filter({ hasText: /Claude/i })
    .first()
    .click();
  await page.locator('.provider-connect .onboarding-advanced-toggle').waitFor();
  await page.locator('.provider-connect .onboarding-advanced-toggle').click();
  await page.locator('.onboarding-code-pill').waitFor();
  const demoToken = 'sk-ant-oat01-smoke-unattended-token-77889900';
  await page.locator('.provider-connect input[type="password"]').fill(demoToken);
  await shot('02-claude-setup-token-dark-en.png', [1280, 860], demoToken);

  // Submit setup-token and verify Launchpad transitions cleanly to model-ready state with masked label (no raw token)
  await page.locator('.provider-connect .oauth-callback-form button').last().click();
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  await page.waitForTimeout(450);
  await shot('03-after-claude-setup-token-connected-dark-en.png', [1280, 860], demoToken);

  const readiness = await invoke('models.readinessSummary', { language: 'en' });
  assert.ok(
    readiness.readyCount >= 1,
    `Expected readyCount >= 1 after setup-token connect, got ${JSON.stringify(readiness)}`,
  );

  assert.deepEqual(errors, [], `Uncaught page errors: ${errors.join('; ')}`);
  console.log(`[onboarding-phase3-smoke] PASS — evidence saved to ${evidence}`);
} finally {
  if (desktop) await desktop.close();
}
