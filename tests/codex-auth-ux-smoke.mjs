import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const app = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-codex-ux-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-codex-ux-profile-'));
const localCodex = await mkdtemp(join(tmpdir(), 'tidehand-codex-ux-local-'));
const fakeHome = await mkdtemp(join(tmpdir(), 'tidehand-codex-ux-home-'));
await mkdir(evidence, { recursive: true });
await writeFile(join(localCodex, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture' } }), {
  mode: 0o600,
});

let desktop;
let page;
const errors = [];

async function shot(name) {
  await page.screenshot({ path: join(evidence, name), animations: 'disabled', scale: 'css' });
}

async function invoke(command, payload = {}) {
  const result = await page.evaluate(([name, input]) => window.tidehand.invoke(name, input), [command, payload]);
  assert.equal(result.ok, true, `${command} failed: ${JSON.stringify(result)}`);
  return result.value;
}

async function checkDialogLayout(dialog) {
  const overflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  assert.equal(overflow, false, 'Dialog must not overflow horizontally');
}

try {
  const env = { ...process.env, HOME: fakeHome, CODEX_HOME: localCodex };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: app,
    env,
    args: [`--tidehand-test-data=${profile}`, '--use-mock-keychain'],
  });
  page = await desktop.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForFunction(() => typeof window.tidehand?.invoke === 'function');
  await page.setViewportSize({ width: 1280, height: 820 });

  // Stub external browser open so we can capture the official OAuth URL without popping Safari/Chrome.
  await desktop.evaluate(({ shell }) => {
    globalThis.tidehandOpenedAuthUrls = [];
    shell.openExternal = async (value) => {
      globalThis.tidehandOpenedAuthUrls.push(value);
    };
  });

  async function setColorMode(mode) {
    const snap = await invoke('appearance.get');
    await invoke('appearance.update', { expectedVersion: snap.preference.version, patch: { mode } });
    await page.waitForTimeout(150);
  }

  // Switch to Simplified Chinese + Light Stone mode (matching user's screenshot environment).
  await page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await setColorMode('light');
  await page.evaluate(() => {
    location.hash = '#/settings/models';
  });
  await page.getByRole('button', { name: '添加连接', exact: true }).waitFor();

  // Seed one existing Codex subscription connection so multi-account peer logic is active.
  await invoke('models.saveConnection', { kind: 'codex', name: 'OpenAI · Codex' });

  // 1. OpenAI wizard in zh-CN Light mode (with existing peer -> Step 1 must NOT show top placement box!)
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('searchbox').fill('OpenAI');
  await dialog.getByRole('button', { name: /^OpenAI/ }).click();
  await dialog.getByRole('button', { name: /复用本机已登录的 Codex 账号/ }).waitFor();
  await dialog.getByRole('button', { name: /登录另一个 ChatGPT 订阅账号/ }).waitFor();
  await dialog.getByRole('button', { name: /使用 OpenAI API Key/ }).waitFor();
  assert.equal(await dialog.getByText('账号归属方式').count(), 0, 'Step 1 must not show top placement jargon');
  assert.equal(
    await dialog.getByText('重新登录', { exact: true }).count(),
    0,
    'Step 1 must not show confusing 重新登录',
  );
  await checkDialogLayout(dialog);
  await shot('01-codex-step1-zh-light.png');

  // 2. Click browser sign-in -> transitions cleanly to Step 2 multi-account placement picker
  await dialog.getByRole('button', { name: /登录另一个 ChatGPT 订阅账号/ }).click();
  await dialog.getByTestId('subscription-placement-picker').waitFor();
  await dialog.getByRole('radio', { name: /加入 OpenAI 账号池（自动轮换额度）/ }).waitFor();
  await dialog.getByRole('radio', { name: /保留为独立连接（手动单独选用）/ }).waitFor();
  await checkDialogLayout(dialog);
  await shot('02-codex-step2-placement-zh-light.png');

  // 3. Proceed to browser sign-in -> verifies isolated config.toml (file store) + focused waiting panel!
  const devCodex = resolve('node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex');
  // Ensure managed/system codex runtime is reachable; wait up to 90s if runtime prepares.
  await dialog.getByRole('button', { name: '前往浏览器登录', exact: true }).click();
  await dialog.getByText('等待浏览器完成登录').waitFor({ timeout: 90_000 });
  assert.equal(
    await dialog.getByRole('button', { name: /复用本机已登录的 Codex 账号/ }).count(),
    0,
    'Waiting state should hide option list',
  );
  const openedUrls = await desktop.evaluate(() => globalThis.tidehandOpenedAuthUrls);
  assert.ok(openedUrls.length >= 1, 'Expected official OAuth URL to be opened');
  assert.match(openedUrls[0], /^https:\/\/(auth\.openai\.com|chatgpt\.com)\//);
  await checkDialogLayout(dialog);
  await shot('03-codex-step3-waiting-zh-light.png');

  // Verify the isolated Codex profile directory contains config.toml with cli_auth_credentials_store = "file"
  const codexRoot = join(profile, 'workspace', 'model-runtimes', 'codex');
  const entries = await readdir(codexRoot);
  assert.ok(entries.length >= 1, 'Expected isolated codex profile dir to exist');
  const cfg = await readFile(join(codexRoot, entries[0], 'config.toml'), 'utf8');
  assert.equal(
    cfg.trim(),
    'cli_auth_credentials_store = "file"',
    'Expected isolated profile config.toml to force file store',
  );

  // Cancel waiting login -> cleanly returns to Step 1
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await dialog.getByRole('button', { name: /登录另一个 ChatGPT 订阅账号/ }).waitFor();

  // 4. Switch to Dark mode + English to verify bilingual dark visual polish & Claude wizard consistency
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await page.getByRole('button', { name: 'English', exact: true }).click();
  await setColorMode('dark');
  await page.evaluate(() => {
    location.hash = '#/settings/models';
  });
  await page.getByRole('button', { name: 'Add connection', exact: true }).click();
  const darkDialog = page.getByRole('dialog');
  await darkDialog.getByRole('searchbox').fill('OpenAI');
  await darkDialog.getByRole('button', { name: /^OpenAI/ }).click();
  await darkDialog.getByRole('button', { name: /Sign in with another ChatGPT account/ }).waitFor();
  await checkDialogLayout(darkDialog);
  await shot('04-codex-step1-en-dark.png');

  await darkDialog.getByRole('button', { name: /Sign in with another ChatGPT account/ }).click();
  await darkDialog.getByRole('radio', { name: /Join OpenAI account pool/ }).waitFor();
  await darkDialog.getByRole('radio', { name: /Keep as standalone connection \(manual pick\)/ }).click();
  await checkDialogLayout(darkDialog);
  await shot('05-codex-step2-placement-en-dark.png');

  // Also check Anthropic (Claude Code) wizard in zh-CN Dark mode for consistency
  await darkDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.evaluate(() => {
    location.hash = '#/settings/general';
  });
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.evaluate(() => {
    location.hash = '#/settings/models';
  });
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  const claudeDialog = page.getByRole('dialog');
  await claudeDialog.getByRole('searchbox').fill('Anthropic');
  await claudeDialog.getByRole('button', { name: /^Anthropic/ }).click();
  await claudeDialog.getByRole('button', { name: /复用本机已登录的 Claude Code 账号/ }).waitFor();
  await claudeDialog.getByRole('button', { name: /用浏览器登录 Claude 订阅账号/ }).waitFor();
  await claudeDialog.getByRole('button', { name: /使用 Anthropic API Key/ }).waitFor();
  await checkDialogLayout(claudeDialog);
  await shot('06-claude-step1-zh-dark.png');

  assert.deepEqual(errors, [], `Unexpected renderer errors: ${errors.join('; ')}`);
  console.log(
    JSON.stringify({
      ok: true,
      evidence,
      openedHost: new URL(openedUrls[0]).hostname,
      codexConfig: cfg.trim(),
      devCodexExists: Boolean(devCodex),
    }),
  );
} finally {
  await desktop?.close().catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  await rm(localCodex, { recursive: true, force: true }).catch(() => {});
  await rm(fakeHome, { recursive: true, force: true }).catch(() => {});
}
