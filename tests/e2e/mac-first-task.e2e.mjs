import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';
import { startFakeOpenAiServer } from './electron-harness.mjs';

if (process.platform !== 'darwin') process.exit(0);
const home = await mkdtemp(join(tmpdir(), 'th-first-mac-'));
const provider = await startFakeOpenAiServer();
const env = {
  HOME: home,
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  TMPDIR: tmpdir(),
  LANG: 'en_US.UTF-8',
  TIDEHAND_TELEMETRY_DISABLED: '1',
  CODEX_HOME: join(home, '.codex'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
};
const errors = [];
let app;
try {
  app = await electron.launch({
    args: ['.', '--use-mock-keychain', '--tidehand-test-data=' + join(home, 'profile')],
    env,
    timeout: 20000,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (error) => errors.push(error.message));
  const invoke = async (action, input = {}) => {
    const result = await page.evaluate(([action, input]) => window.tidehand.invoke(action, input), [action, input]);
    assert.equal(result.ok, true, action + ' ' + result.error?.code);
    return result.value;
  };
  const shot = async (name) => {
    if (!process.env.TIDEHAND_EVIDENCE) return;
    await mkdir(process.env.TIDEHAND_EVIDENCE, { recursive: true });
    await page.waitForTimeout(300);
    await page.screenshot({
      path: join(process.env.TIDEHAND_EVIDENCE, name + '.png'),
      scale: 'css',
      animations: 'disabled',
    });
  };
  const input = page.locator('.first-dock textarea');
  await input.waitFor();
  await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA');
  await shot('first');
  await page.locator('.first-header button').first().click();
  await page.locator('html[lang="zh-CN"]').waitFor();
  await shot('first-zh');
  await input.fill('整理一份周报。完成 5 次访谈，修复 2 个登录问题，下周测试新版首页。');
  await page.locator('.first-extras button').first().click();
  await shot('sample');
  await page.locator('.first-sample > button').click();
  assert.match(await input.inputValue(), /5 次访谈/);
  await page.locator('.first-dock .first-primary').click();
  await shot('choose');
  await page.locator('.first-save').click();
  await page.reload();
  await input.waitFor();
  assert.match(await input.inputValue(), /5 次访谈/);
  assert.equal(provider.requests.length, 0);
  assert.equal((await invoke('bots.list')).length, 0);
  await invoke('appearance.update', { mode: 'dark' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await shot('first-dark');
  assert.equal(await page.locator('.coast-plane').evaluate((el) => getComputedStyle(el).animationName), 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const saved = await invoke('models.saveConnection', {
    kind: 'pi',
    name: 'Local fixture',
    baseUrl: provider.baseUrl,
    protocol: 'openai-chat',
    apiKey: 'e2e-fixture-key',
    configuredModels: true,
    models: [{ modelId: 'e2e-fixture-model', name: 'Fixture', tools: true }],
  });
  await invoke('models.setDefault', {
    selection: { kind: 'direct', connectionId: saved.id, modelId: 'e2e-fixture-model' },
  });
  await page.reload();
  await page.locator('.first-picker').filter({ hasText: 'Local fixture' }).waitFor();
  await shot('connected');
  await page.evaluate(() => {
    window.__firstAnimations = [];
    document.addEventListener('animationstart', (e) => window.__firstAnimations.push(e.animationName));
  });
  assert.equal(provider.requests.length, 0);
  await page.locator('.first-dock .first-primary').click();
  await page.waitForFunction(() => location.hash.includes('/bots/'));
  await page.locator('.first-reply button').waitFor();
  await page.locator('#main-content').getByText('E2E fixture reply.', { exact: true }).first().waitFor();
  await page.waitForFunction(() => window.__firstAnimations.includes('coast-light'));
  assert.equal(await page.evaluate(() => window.__firstAnimations.includes('first-composer-arrival')), true);
  await shot('response');
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0].tools?.length ?? 0, 0);
  assert.equal((await invoke('bots.list')).length, 1);
  await page.locator('.first-reply button').click();
  await page.locator('dialog[open]').waitFor();
  await shot('weekly');
  assert.equal(await page.locator('dialog[open] input[type="time"]').inputValue(), '16:00');
  await page.locator('dialog[open]').getByText('每周', { exact: true }).first().waitFor();
  await page.locator('dialog[open]').getByText('周五', { exact: true }).first().waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  assert.equal((await invoke('schedules.list')).rules.length, 0);
  await page.evaluate(() => {
    location.hash = '#/home';
  });
  await page.locator('.first-reply button').waitFor();
  assert.equal(await page.locator('.first-reply-lit').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Mac first task passed.');
} finally {
  await app?.close();
  await provider.close();
  await rm(home, { recursive: true, force: true });
}
