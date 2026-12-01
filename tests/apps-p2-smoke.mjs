import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-p2-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-p2-profile-'));
const driverDir = await mkdtemp(join(tmpdir(), 'tidehand-cua-smoke-'));
await mkdir(evidence, { recursive: true });

// Provide a lightweight local `cua-driver` stub so packaged Electron smoke tests
// exercise the real serve + mcp handshake without downloading 43 MB from GitHub.
const fakeDriverPath = join(driverDir, 'cua-driver');
writeFileSync(
  fakeDriverPath,
  `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');
const args = process.argv.slice(2);
const mode = args[0];
const sock = args[args.indexOf('--socket') + 1];
if (mode === 'serve') {
  try { fs.unlinkSync(sock); } catch {}
  const srv = net.createServer((c) => c.end());
  srv.listen(sock);
  const stop = () => srv.close(() => { try { fs.unlinkSync(sock); } catch {} process.exit(0); });
  process.on('SIGTERM', stop);
  process.stdin.on('end', stop);
  process.stdin.resume();
} else if (mode === 'mcp') {
  const tools = [
    { name: 'check_permissions', description: 'Check TCC permissions', inputSchema: { type: 'object', properties: {} } },
    { name: 'accessibility_tree', description: 'Inspect Accessibility tree', inputSchema: { type: 'object', properties: {} } },
    { name: 'screenshot', description: 'Capture display screenshot', inputSchema: { type: 'object', properties: {} } },
    { name: 'click', description: 'Background click', inputSchema: { type: 'object', properties: {} } },
    { name: 'type_text', description: 'Type text', inputSchema: { type: 'object', properties: {} } },
  ];
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    let result = {};
    if (msg.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } };
    else if (msg.method === 'tools/list') result = { tools };
    else if (msg.method === 'tools/call' && msg.params?.name === 'check_permissions') {
      result = { structuredContent: { screen_recording: true, accessibility: true }, content: [] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  });
}
`,
  { mode: 0o755 },
);
chmodSync(fakeDriverPath, 0o755);

let desktop;
const errors = [];
try {
  const env = { ...process.env, TIDEHAND_CUA_DRIVER_PATH: fakeDriverPath };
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

  const bot = await invoke('bots.save', {
    name: 'Automation BOT',
    role: 'Respond to local scripts and desktop checks',
  });

  // 1. Settings -> Apps -> Local initial view showing open-source trycua/cua driver badge
  await go('settings/mcp');
  await page.getByRole('tab', { name: 'Local', exact: true }).click();
  await page.getByText('cua-driver runtime', { exact: true }).waitFor();
  await page.getByText(/trycua\/cua · 0\.52\.9 · MIT/).waitFor();
  await shot('01-local-capabilities-initial-en-light.png', [1280, 860]);

  // 2. Enable Local Agent API -> verify discovery.json -> approve external Raycast request
  await page.getByRole('switch', { name: 'Local Agent API (127.0.0.1)' }).click();
  await page.getByRole('button', { name: 'New CLI token', exact: true }).waitFor();
  const discoveryPath = join(profile, 'workspace', 'local-agent', 'discovery.json');
  assert.equal(existsSync(discoveryPath), true, 'discovery.json should be created');
  assert.equal(statSync(discoveryPath).mode & 0o777, 0o600);
  const discovery = JSON.parse(readFileSync(discoveryPath, 'utf8'));

  const authRes = await fetch(`${discovery.baseUrl}/v1/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appName: 'Raycast Helper', scopes: ['bots:read', 'runs:write'] }),
  });
  assert.equal(authRes.status, 202);
  const authReq = await authRes.json();

  await page.getByText('Raycast Helper', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await page.getByText('Authorized local apps', { exact: true }).waitFor();

  const pollRes = await fetch(`${discovery.baseUrl}/v1/authorize/${authReq.requestId}`, {
    headers: { 'x-poll-token': authReq.pollToken },
  });
  const pollBody = await pollRes.json();
  assert.equal(pollBody.status, 'approved');
  assert.ok(pollBody.token?.startsWith('th_app_'));

  // 3. Enable macOS Computer Use -> starts cua-driver daemon + discovers 5 tools + reads live permissions
  await page.getByRole('switch', { name: 'macOS Computer Use' }).click();
  await page.getByText('Running · 5 tools', { exact: true }).waitFor();
  await page.getByText('Accessibility permission', { exact: true }).scrollIntoViewIfNeeded();
  await shot('02-cua-driver-running-en-light.png');

  // 4. BOT Inspector -> Computer Use switch toggled ON -> creates computer_use:* F10 grant
  await go(`bots/${bot.id}`);
  const details = page.getByRole('complementary', { name: 'BOT details' });
  await details.getByText('Computer Use', { exact: true }).waitFor();
  const computerSwitch = details.getByRole('switch', { name: 'Computer Use' });
  await computerSwitch.click();
  await page.waitForFunction(() => {
    const el = document.querySelector('aside button[role="switch"][aria-label="Computer Use"]');
    return el?.getAttribute('aria-checked') === 'true';
  });
  const grants = await invoke('grants.list');
  assert.equal(
    grants.some((g) => g.executor.id === bot.id && g.toolName === 'computer_use:*'),
    true,
  );
  await shot('03-bot-inspector-cua.png');

  // 5. Simplified Chinese + Dark Mode + 420px narrow window on Local capabilities
  await go('settings/general');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手');
  await go('settings/mcp');
  await page.getByRole('tab', { name: '本机能力', exact: true }).click();
  await page.getByText('cua-driver 开源驱动', { exact: true }).waitFor();
  await page.getByText('运行中 · 5 个工具', { exact: true }).waitFor();
  await page.getByText('辅助功能权限', { exact: true }).scrollIntoViewIfNeeded();
  await shot('04-cua-driver-narrow-zh-dark.png', [420, 820]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert.equal(overflow, false, 'Narrow 420px Local capabilities must not overflow horizontally');

  assert.deepEqual(errors, []);
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
  console.log(JSON.stringify({ result: 'passed', evidence, errors }, null, 2));
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
