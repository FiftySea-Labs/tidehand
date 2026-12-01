import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-p1-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-p1-profile-'));
await mkdir(evidence, { recursive: true });

const pendingUpdates = [];
const sentMessages = [];

const mockTelegramApi = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const method = (req.url ?? '').split('/').pop();

    if (method === 'getMe') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ok: true,
          result: { id: 88001, username: 'tidehand_p1_bot', first_name: 'TideHand P1' },
        }),
      );
      return;
    }
    if (method === 'getUpdates') {
      const batch = pendingUpdates.splice(0, pendingUpdates.length);
      if (batch.length) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: batch }));
        return;
      }
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: [] }));
        }
      }, 120);
      return;
    }
    if (method === 'sendMessage') {
      sentMessages.push({ chat_id: String(body.chat_id), text: String(body.text) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ok: true,
          result: { message_id: 900 + sentMessages.length },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result: true }));
  } catch (err) {
    res.writeHead(500).end(String(err));
  }
});

await new Promise((resolveListen, reject) => {
  mockTelegramApi.once('error', reject);
  mockTelegramApi.listen(0, '127.0.0.1', resolveListen);
});
const telegramBase = `http://127.0.0.1:${mockTelegramApi.address().port}`;

let desktop;
const errors = [];
try {
  const env = { ...process.env, TIDEHAND_TELEGRAM_API_BASE: telegramBase };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: executable,
    env,
    args: ['--use-mock-keychain', `--tidehand-test-data=${profile}`],
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(12_000);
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
  const shot = async (name, size) => {
    if (size) {
      const win = await desktop.browserWindow(page);
      await win.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await page.waitForFunction(([w]) => Math.abs(innerWidth - w) <= 2, size);
    }
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // Seed one BOT so channel binding & inspector verification work cleanly.
  const bot = await invoke('bots.save', { name: 'Ops Assistant', role: 'Handle team messages and web checks' });

  // 1. Settings -> Channels empty quick-start view (EN Light)
  await go('settings/channels');
  await page.getByRole('heading', { name: 'Channels', exact: true }).waitFor();
  await page.getByText('Feishu / Lark', { exact: true }).waitFor();
  await page.getByText('Telegram', { exact: true }).waitFor();
  await shot('01-channels-empty-en-light.png', [1280, 860]);

  // 2. Open Connect channel modal (Feishu WS form)
  const feishuRow = page.locator('.apps-catalog-row').filter({ hasText: 'Feishu / Lark' });
  await feishuRow.getByRole('button', { name: 'Connect', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('heading', { name: 'Connect channel', exact: true }).waitFor();
  await shot('02-channel-connect-modal.png');

  // 3. Switch modal to Telegram and connect to loopback mock Bot API through real UI
  await dialog.getByRole('button', { name: 'Telegram', exact: true }).click();
  await dialog.getByLabel(/Bot Token/i).fill('123456:P1_SMOKE_TOKEN_VALUE');
  await dialog.getByRole('button', { name: /^save$/i }).click();
  await page.getByText('Telegram Bot', { exact: true }).waitFor();
  await page.getByText('Connected', { exact: true }).waitFor();

  // Trigger DM TOFU owner claim over live long-polling
  pendingUpdates.push({
    update_id: 1,
    message: {
      message_id: 42,
      from: { id: 10086, first_name: 'Owner' },
      chat: { id: 10086, type: 'private' },
      text: 'Hello from Telegram',
    },
  });
  await page.getByText('Owner bound', { exact: true }).waitFor();
  await shot('03-channels-connected-en-light.png');

  // 4. Settings -> Apps -> Local tab (Controlled Browser)
  await go('settings/mcp');
  await page.getByRole('tab', { name: 'Local', exact: true }).click();
  const browserSwitch = page.getByRole('switch', { name: 'Controlled Browser' });
  await browserSwitch.waitFor();
  await browserSwitch.click();
  await page.getByText('Allowed domains (optional)', { exact: true }).waitFor();
  await page.locator('.setting-input').fill('github.com, linear.app');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.setting-input')?.value === 'github.com, linear.app');
  await shot('04-apps-local-browser-en-light.png');

  // 5. BOT Inspector -> Controlled Browser toggle ON + bound Telegram channel row
  await go(`bots/${bot.id}`);
  const details = page.getByRole('complementary', { name: 'BOT details' });
  await details.getByText('Controlled Browser', { exact: true }).waitFor();
  await details.getByText('Telegram Bot', { exact: true }).waitFor();
  const inspectorBrowserSwitch = details.getByRole('switch', { name: 'Controlled Browser' });
  await inspectorBrowserSwitch.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('aside button[role="switch"][aria-label="Controlled Browser"]');
    return el?.getAttribute('aria-checked') === 'true';
  });
  const grants = await invoke('grants.list');
  assert.equal(grants.filter((g) => g.executor.id === bot.id && g.toolName.startsWith('browser_')).length, 5);
  await shot('05-bot-inspector-p1.png');

  // 6. Simplified Chinese + Dark Mode + 420px narrow window on Settings -> Channels
  await go('settings/general');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手');
  await go('settings/channels');
  await page.getByRole('heading', { name: '消息渠道', exact: true }).waitFor();
  await shot('06-channels-narrow-zh-dark.png', [420, 820]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, 'Narrow 420px Channels settings must not overflow horizontally');

  assert.deepEqual(errors, []);
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
  console.log(JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
} finally {
  if (desktop) await desktop.close().catch(() => {});
  mockTelegramApi.closeAllConnections?.();
  mockTelegramApi.close();
}
