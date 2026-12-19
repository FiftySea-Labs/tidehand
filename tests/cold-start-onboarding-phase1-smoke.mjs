import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';
import { resolvePackagedAppExecutable } from './e2e/resolve-app.mjs';

const useDevElectron = process.env.TIDEHAND_APP_EXECUTABLE === 'dev';
const executable = useDevElectron ? undefined : resolvePackagedAppExecutable();
const evidence =
  process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-onboarding-phase1-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-onboarding-phase1-profile-'));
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
    await invoke('settings.save', { language }).catch(() => {});
    await page.evaluate((lang) => {
      const existing = JSON.parse(localStorage.getItem('tidehand.preferences') || '{}');
      localStorage.setItem('tidehand.preferences', JSON.stringify({ ...existing, language: lang }));
      document.documentElement.lang = lang;
      window.tidehand.setPresentation(lang, existing.theme || 'light');
    }, language);
    await page.reload();
    await page.waitForFunction(() => !!window.tidehand?.invoke);
  };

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

  const assertNoHorizontalOverflow = async (label) => {
    const dims = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    assert.ok(
      dims.scrollWidth <= dims.innerWidth + 2,
      `${label}: horizontal overflow detected (${dims.scrollWidth} > ${dims.innerWidth})`,
    );
  };

  const shot = async (name, size) => {
    if (size) await setSize(size[0], size[1]);
    await page.waitForTimeout(350);
    await assertNoHorizontalOverflow(name);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // A fresh Mac workspace accepts input while the model probe is running.
  const mac = process.platform === 'darwin';
  const entry = page.locator(mac ? '.first-visit textarea' : '.onboarding-dual-choice');
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await entry.waitFor();
  await shot('01-choice-light-zh.png', [1280, 820]);

  // 2. Compact narrow width (760px): the entry stays usable without overflow
  await shot('02-choice-compact-light-zh.png', [760, 820]);

  // 3. Stone Dark mode in English
  await setThemeMode('dark');
  await setLanguage('en');
  await entry.waitFor();
  await shot('03-choice-dark-en.png', [1280, 820]);

  // 4. Switch back to Light zh-CN and test Intent-First Park -> QuickModelConnectBar + Draft Escape
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await page
    .locator(mac ? '.first-visit textarea' : '.onboarding-textarea')
    .fill('每周五帮我汇总本周产品反馈并输出结构化周报');
  await page.locator(mac ? '.first-dock .first-primary' : '.onboarding-submit-btn').click();
  await page.locator(mac ? '.first-model' : '.onboarding-connect-panel').waitFor();
  await shot('04-connect-panel-light-zh.png', [1280, 820]);

  // Click Draft Escape -> opens deterministic Flow blueprint preview (0-model graceful fallback)
  await page.locator(mac ? '.first-save' : '.onboarding-draft-escape button').click();
  await page.locator('.onboarding-preview').waitFor();
  await shot('05-blueprint-flow-light-zh.png', [1280, 820]);

  // Switch segmented control to BOT and verify dark mode preview
  await setThemeMode('dark');
  await page.locator('.onboarding-preview .choices button').first().click();
  await page.waitForTimeout(200);
  await shot('06-blueprint-bot-dark-zh.png', [1280, 820]);

  // 5. Commit blueprint -> navigates directly to created BOT with starter prompts & Launchpad exits
  await setThemeMode('light');
  await page.locator('.onboarding-preview-actions button.primary').click();
  await page.waitForFunction(() => location.hash.startsWith('#/bots/'));
  await page.waitForTimeout(450);
  assert.equal(await page.locator('.onboarding-launchpad').count(), 0, 'Launchpad should exit after creation');
  assert.equal((await invoke('schedules.list')).rules.length, 0);
  assert.equal(await page.locator('.first-visit,.turn-error-card').count(), 0);
  await shot('07-created-bot-chat-light-zh.png', [1280, 820]);

  // 6. Verify + New menu has Guided Create entry & BotEditor allows name-only creation with template pills
  await page.locator('button[aria-label="新建"], button[aria-label="New"]').first().click();
  await page.locator('dialog[open]').waitFor();
  await shot('08-new-menu-light-zh.png', [1280, 820]);

  // Open New BOT modal and inspect compact template pills + name-only submit enabled
  await page.locator('dialog[open] .entry').nth(1).click();
  await page.locator('.bot-template-row').waitFor();
  await page.locator('dialog[open] input[type="text"], dialog[open] input:not([type])').first().fill('快速测试助手');
  const submitDisabled = await page.locator('dialog[open] button[type="submit"]').isDisabled();
  assert.equal(submitDisabled, false, 'BotEditor submit should be enabled with name only');
  await shot('09-bot-editor-templates-light-zh.png', [1280, 820]);

  assert.deepEqual(errors, [], `Uncaught page errors: ${errors.join('; ')}`);
  console.log(`[onboarding-phase1-smoke] PASS — evidence saved to ${evidence}`);
} finally {
  if (desktop) await desktop.close();
}
