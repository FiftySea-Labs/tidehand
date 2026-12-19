import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';
import { resolvePackagedAppExecutable } from './e2e/resolve-app.mjs';

const useDevElectron = process.env.TIDEHAND_APP_EXECUTABLE === 'dev';
const executable = useDevElectron ? undefined : resolvePackagedAppExecutable();
const evidence =
  process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-onboarding-phase2-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-onboarding-phase2-profile-'));
await mkdir(evidence, { recursive: true });

let desktop;
const errors = [];
try {
  const env = {
    ...process.env,
    OPENAI_API_KEY: 'sk-proj-smoke-secret-value-9f2a',
    DEEPSEEK_API_KEY: 'sk-ds-smoke-secret-value-44bb',
  };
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

  const assertNoLeakAndNoOverflow = async (label) => {
    const check = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      text: document.body.textContent || '',
    }));
    assert.ok(
      check.scrollWidth <= check.innerWidth + 2,
      `${label}: horizontal overflow (${check.scrollWidth} > ${check.innerWidth})`,
    );
    assert.equal(check.text.includes('sk-proj-smoke-secret'), false, `${label}: raw OPENAI_API_KEY leaked into DOM!`);
    assert.equal(check.text.includes('sk-ds-smoke-secret'), false, `${label}: raw DEEPSEEK_API_KEY leaked into DOM!`);
  };

  const shot = async (name, size) => {
    if (size) await setSize(size[0], size[1]);
    await page.waitForTimeout(350);
    await assertNoLeakAndNoOverflow(name);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // 1. Expand right track -> verify ChatGPT SIWC (Tier B) + masked env API keys (Tier C)
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await openModelOptions('other');
  if (!mac) await page.getByText('ChatGPT 套餐直登').waitFor();
  await page.getByText(/OPENAI_API_KEY.*9f2a/).waitFor();
  await shot('01-connect-panel-siwc-and-env-light-zh.png', [1280, 860]);

  // 2. Click masked env key -> explicit single-row confirmation dialog (zero raw key)
  await page.getByText(/OPENAI_API_KEY.*9f2a/).click();
  await page.locator('dialog[open]').waitFor();
  await shot('02-env-import-confirm-modal-light-zh.png', [1280, 860]);
  await page.locator('dialog[open] button').first().click();
  await page.waitForTimeout(150);

  // 3. Click ChatGPT SIWC row -> opens ChatGptConnect modal
  await openModelOptions('accounts');
  await page.getByText('ChatGPT 套餐直登').waitFor();
  // Mac starts the external sign-in on click. Exercise the embedded panel via the wizard below.
  if (!mac) {
    await page.getByText('ChatGPT 套餐直登').click();
    await page.locator('.chatgpt-siwc-panel').waitFor();
    await shot('03-chatgpt-siwc-modal-light-zh.png', [1280, 860]);
    await page.locator('dialog[open] button[aria-label]').first().click();
    await page.waitForTimeout(150);
  }
  await openModelOptions('other');
  // 4. Open ProviderWizard -> OpenAI in Dark mode -> verify all 3 paths (SIWC + Codex + API Key)
  await setThemeMode('dark');
  await page.locator('.onboarding-connect-row').filter({ hasText: 'DeepSeek' }).first().click();
  await page.locator('dialog[open] .provider-wizard, dialog[open]').waitFor();
  await page
    .locator('dialog[open] .back, dialog[open] button')
    .filter({ hasText: /返回|Back/ })
    .first()
    .click();
  await page.locator('dialog[open] input[type="search"]').fill('OpenAI');
  await page.locator('dialog[open] .wizard-item, dialog[open] button').filter({ hasText: 'OpenAI' }).first().click();
  await page.locator('.chatgpt-siwc-panel').waitFor();
  await page.getByText('使用 ChatGPT 登录').waitFor();
  await page.getByText('复用或登录本机 Codex CLI').waitFor();
  await page.getByText('使用 OpenAI API Key').waitFor();
  await shot('04-provider-wizard-openai-3paths-dark-zh.png', [1280, 860]);

  assert.deepEqual(errors, [], `Uncaught page errors: ${errors.join('; ')}`);
  console.log(`[onboarding-phase2-smoke] PASS — evidence saved to ${evidence}`);
} finally {
  if (desktop) await desktop.close();
}
