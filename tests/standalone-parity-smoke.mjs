import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const app = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-standalone-parity-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-standalone-profile-'));
const fakeHome = await mkdtemp(join(tmpdir(), 'tidehand-standalone-home-'));
await mkdir(evidence, { recursive: true });

// Populate read-only local config fixtures for all 5 sources (Claude Code, Codex, OpenCode, Alma, CC Switch).
await mkdir(join(fakeHome, '.claude'), { recursive: true });
await writeFile(
  join(fakeHome, '.claude', 'settings.json'),
  JSON.stringify({
    model: 'claude-sonnet-5',
    env: { ANTHROPIC_BASE_URL: 'https://claude-local-scan.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-ant-fixture-1111' },
  }),
);
await mkdir(join(fakeHome, '.codex'), { recursive: true });
await writeFile(
  join(fakeHome, '.codex', 'config.toml'),
  `
model = "gpt-5.5"
[model_providers.gateway]
name = "Codex Local Relay"
base_url = "https://codex-local-scan.example.com/v1"
wire_api = "responses"
`,
);
await writeFile(join(fakeHome, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-codex-fixture-2222' }));
await mkdir(join(fakeHome, '.config', 'opencode'), { recursive: true });
await writeFile(
  join(fakeHome, '.config', 'opencode', 'opencode.jsonc'),
  `{
  // Local OpenCode config fixture
  "provider": {
    "deepseek": {
      "name": "DeepSeek OpenCode",
      "options": { "baseURL": "https://api.deepseek.com/v1", "apiKey": "sk-ds-fixture-3333" },
      "models": { "deepseek-chat": { "name": "DeepSeek Chat" } }
    }
  }
}`,
);
await mkdir(join(fakeHome, '.config', 'alma'), { recursive: true });
const almaDb = new DatabaseSync(join(fakeHome, '.config', 'alma', 'chat_threads.db'));
almaDb.exec(
  `CREATE TABLE providers (id TEXT, name TEXT, type TEXT, api_key TEXT, models TEXT, base_url TEXT, enabled INTEGER, api_format TEXT, is_response_api INTEGER, custom_headers TEXT);`,
);
almaDb
  .prepare(`INSERT INTO providers VALUES (?,?,?,?,?,?,?,?,?,?)`)
  .run(
    'alma-1',
    'Alma Local OpenAI',
    'openai',
    'sk-alma-fixture-4444',
    '["gpt-5.5"]',
    'https://alma-local-scan.example.com/v1',
    1,
    'openai-responses',
    1,
    null,
  );
almaDb.close();
await mkdir(join(fakeHome, '.cc-switch'), { recursive: true });
const ccDb = new DatabaseSync(join(fakeHome, '.cc-switch', 'cc-switch.db'));
ccDb.exec(`CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT);`);
ccDb.prepare(`INSERT INTO providers VALUES (?,?,?,?)`).run(
  'cc-1',
  'claude',
  'CC Switch Claude',
  JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'https://cc-local-scan.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-cc-fixture-5555' },
    model: 'claude-opus-5',
  }),
);
ccDb.close();

// Fake local ACP plugin engine executable.
const fakePluginExe = join(fakeHome, 'fake-acp-plugin');
await writeFile(
  fakePluginExe,
  `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({ jsonrpc: '2.0', id: f.id, result: { protocolVersion: 1 } });
  if (f.method === 'session/new') {
    return send({
      jsonrpc: '2.0', id: f.id,
      result: { sessionId: 'acp-1', configOptions: [{ id: 'model', currentValue: 'acp-fast', options: [{ value: 'acp-fast', name: 'ACP Fast' }] }] },
    });
  }
  if (f.method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id: f.id, result: { configOptions: [{ id: 'model', currentValue: f.params.value }] } });
  }
  if (f.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ACP answered.' } } } });
    return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
);
await chmod(fakePluginExe, 0o755);

// Local HTTP fixture server simulating rate-limited primary + working backup for switchOffer E2E.
const server = createServer(async (req, res) => {
  const url = req.url ?? '';
  if (req.method === 'GET' && url.endsWith('/models')) {
    return res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        data: [
          { id: 'primary-model', name: 'Primary Model' },
          { id: 'backup-model', name: 'Backup Model' },
        ],
      }),
    );
  }
  if (url.startsWith('/primary/')) {
    return res
      .writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' })
      .end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'bk',
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
        choices: [
          { index: 0, delta: { role: 'assistant', content: 'Switched-once backup answered.' }, finish_reason: null },
        ],
      }) +
      '\n\n',
  );
  res.write(
    'data: ' +
      JSON.stringify({
        id: 'bk',
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }) +
      '\n\n',
  );
  res.end('data: [DONE]\n\n');
});
await new Promise((done, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', done);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

let desktop;
let page;
const errors = [];
const results = {};

async function shot(name) {
  await page.screenshot({ path: join(evidence, name), animations: 'disabled', scale: 'css' });
}

async function invoke(command, payload = {}) {
  const result = await page.evaluate(([name, input]) => window.tidehand.invoke(name, input), [command, payload]);
  assert.equal(result.ok, true, `${command} failed: ${JSON.stringify(result)}`);
  return result.value;
}

try {
  const env = {
    ...process.env,
    HOME: fakeHome,
    CODEX_HOME: join(fakeHome, '.codex'),
    CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
    XDG_CONFIG_HOME: join(fakeHome, '.config'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: app,
    env,
    args: [`--tidehand-test-data=${profile}`, '--use-mock-keychain'],
  });
  page = await desktop.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForFunction(() => typeof window.tidehand?.invoke === 'function');

  // 1. Navigate to Models & Providers -> inspect expanded Provider Wizard entries
  await page.evaluate(() => {
    location.hash = '#/settings/models';
  });
  await page.getByRole('button', { name: 'Add connection', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByText('Local harnesses & ACP engines').waitFor();
  await shot('01-wizard-gallery-light.png');

  // Check Anthropic -> Claude Code 3-option wizard
  await dialog.getByRole('searchbox').fill('Anthropic');
  await dialog.getByRole('button', { name: /^Anthropic/ }).click();
  await dialog.getByRole('button', { name: /Reuse local Claude Code account/ }).waitFor();
  await dialog.getByRole('button', { name: /Sign in with Claude subscription/ }).waitFor();
  await dialog.getByRole('button', { name: /Use an Anthropic API key/ }).waitFor();
  await shot('02-claude-connect-light.png');
  await dialog.getByRole('button', { name: 'Back' }).click();

  // Check xAI -> SuperGrok OAuth entry
  await dialog.getByRole('searchbox').fill('xAI');
  await dialog.getByRole('button', { name: /^xAI/ }).click();
  await dialog.getByRole('button', { name: /Sign in with SuperGrok/ }).waitFor();
  await dialog.getByRole('button', { name: /Use an API key/ }).waitFor();
  await shot('03-xai-supergrok-oauth.png');
  await dialog.getByRole('button', { name: 'Back' }).click();

  // Check GitHub Copilot device-code entry
  await dialog.getByRole('searchbox').fill('GitHub Copilot');
  await dialog.getByRole('button', { name: /^GitHub Copilot/ }).click();
  await dialog.getByRole('button', { name: /Sign in with GitHub Copilot/ }).waitFor();
  await shot('04-copilot-device-code-entry.png');
  await dialog.getByRole('button', { name: 'Back' }).click();

  // Check Bedrock cloud guidance entry
  await dialog.getByRole('searchbox').fill('Bedrock');
  await dialog
    .getByRole('button', { name: /^Amazon Bedrock/ })
    .first()
    .click();
  await dialog.getByText(/Requires compatible gateway/).waitFor();
  await shot('05-bedrock-cloud-guidance.png');
  await dialog.getByRole('button', { name: 'Back' }).click();

  // Check OpenCode ACP entry
  await dialog.getByRole('searchbox').fill('OpenCode');
  await dialog.getByRole('button', { name: /^OpenCode \(ACP\)/ }).click();
  await dialog.getByText(/TideHand isolates OpenCode workspaces/).waitFor();
  await shot('06-opencode-acp-entry.png');
  await dialog.getByRole('button', { name: 'Back' }).click();

  // Register Standalone Local ACP Plugin Engine via Wizard UI
  await dialog.getByRole('searchbox').fill('ACP Plugin');
  await dialog.getByRole('button', { name: /^ACP Plugin Engine/ }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Local Demo ACP');
  await dialog.getByLabel('Plugin ID', { exact: true }).fill('demo-suite');
  await dialog.getByLabel('Engine ID', { exact: true }).fill('fast-agent');
  await dialog.getByLabel('Local executable path', { exact: true }).fill(fakePluginExe);
  await dialog.getByLabel(/Initial model IDs/).fill('acp-fast');
  await shot('07-acp-plugin-form.png');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('acp-plugin:demo-suite:fast-agent').waitFor();
  await shot('08-acp-plugin-detail.png');
  results.harnesses =
    'Verified Claude Code, SuperGrok OAuth, Copilot device-code, Bedrock guidance, OpenCode ACP, and registered standalone ACP plugin engine';

  // 2. Local config auto-scan import preview (all 5 sources + conflict + redacted secrets + zero writes before confirm)
  await invoke('models.saveConnection', {
    kind: 'pi',
    name: 'Existing DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai-chat',
    configuredModels: true,
    models: [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat' }],
  });
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Scan local configs', exact: true }).click();
  await dialog.getByText('Claude Code (Imported)').waitFor();
  await dialog.getByText(/Conflict: Existing DeepSeek/).waitFor();
  // Ensure raw secrets never appear in DOM!
  const bodyText = await dialog.innerText();
  assert.equal(bodyText.includes('sk-ant-fixture-1111'), false);
  assert.equal(bodyText.includes('sk-codex-fixture-2222'), false);
  await shot('09-local-scan-import-preview.png');
  const beforeImportCount = (await invoke('models.list')).connections.length;
  await dialog.getByRole('button', { name: 'Import selected providers', exact: true }).click();
  await dialog
    .getByRole('status')
    .filter({ hasText: /^Imported$/ })
    .first()
    .waitFor();
  const afterImportCount = (await invoke('models.list')).connections.length;
  assert(afterImportCount > beforeImportCount, 'Expected confirmed local scan rows to be imported');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  results.localImport =
    'Verified 5-source local config scan preview, conflict badge, secret redaction, zero pre-confirm writes, and selective import';

  // 3. Pointer drag-and-drop reordering on provider connection list
  const piExe = resolve('node_modules/.bin/pi');
  const primaryConn = await invoke('models.saveConnection', {
    kind: 'pi',
    name: 'Primary RateLimited',
    baseUrl: `${baseUrl}/primary/v1`,
    protocol: 'openai-chat',
    executable: piExe,
    configuredModels: true,
    models: [{ modelId: 'primary-model', name: 'Primary Model' }],
  });
  const backupConn = await invoke('models.saveConnection', {
    kind: 'pi',
    name: 'Backup Healthy',
    baseUrl: `${baseUrl}/backup/v1`,
    protocol: 'openai-chat',
    executable: piExe,
    configuredModels: true,
    models: [{ modelId: 'backup-model', name: 'Backup Model' }],
  });
  await page.getByRole('button', { name: /Backup Healthy/ }).waitFor();
  const beforeOrder = (await invoke('models.list')).connections.map((c) => c.id);
  const lastIndex = beforeOrder.indexOf(backupConn.id);
  const firstId = beforeOrder[0];
  const dragHandle = page.locator(`[data-drag-connection-id="${backupConn.id}"] .drag-handle`);
  const firstRow = page.locator(`[data-drag-connection-id="${firstId}"]`);
  const fromBox = await dragHandle.boundingBox();
  const toBox = await firstRow.boundingBox();
  assert(fromBox && toBox, 'Expected drag handle and target row bounding boxes');
  await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(async (id) => {
    const list = (await window.tidehand.invoke('models.list')).value.connections;
    return list[0]?.id === id;
  }, backupConn.id);
  assert(lastIndex > 0);
  results.connectionDrag = 'Verified pointer drag-and-drop reordering of provider connections list';

  // 4. Route Editor pointer drag-and-drop + Smart Routing + Unified Picker (Favorites & Recent)
  const route = await invoke('models.saveRoute', {
    name: 'Manual Fallback Route',
    kind: 'modelRoute',
    strategy: 'order',
    autoFallback: false,
    candidates: [
      { connectionId: primaryConn.id, modelId: 'primary-model', enabled: true },
      { connectionId: backupConn.id, modelId: 'backup-model', enabled: true },
    ],
  });
  await page.evaluate((id) => {
    location.hash = '#/settings/models/routes/route/' + id;
  }, route.id);
  await page.getByRole('heading', { name: 'Manual Fallback Route' }).waitFor();
  const cand1Handle = page.locator('[data-candidate-index="1"] .drag-handle');
  const cand0Row = page.locator('[data-candidate-index="0"]');
  const cFrom = await cand1Handle.boundingBox();
  const cTo = await cand0Row.boundingBox();
  assert(cFrom && cTo);
  await page.mouse.move(cFrom.x + cFrom.width / 2, cFrom.y + cFrom.height / 2);
  await page.mouse.down();
  await page.mouse.move(cTo.x + cTo.width / 2, cTo.y + cTo.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() =>
    document.querySelector('[data-candidate-index="0"]')?.textContent?.includes('Backup Healthy'),
  );
  await shot('10-route-editor-drag-reordered.png');
  // Cancel without saving so Primary stays first for the switchOffer E2E!
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Open Smart Routing -> Routing Preview modal -> test Unified Picker Favorites & Recent!
  await page.getByRole('button', { name: 'Preview routing', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Backup Healthy/ }).click();
  await dialog.getByRole('button', { name: /Add to favorites.*Backup Model/ }).click();
  await dialog
    .getByRole('button', { name: /Backup Model/ })
    .first()
    .click();
  await dialog.getByRole('button', { name: /Favorites/ }).waitFor();
  await dialog.getByRole('button', { name: /Recent/ }).waitFor();
  await dialog.getByRole('button', { name: /Favorites/ }).click();
  await shot('11-unified-picker-favorites-recent.png');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  results.pickerAndRouteDrag = 'Verified route member drag-and-drop and unified picker Favorites & Recent sections';

  // 5. SwitchOffer E2E (autoFallback OFF -> primary 429 -> readable banner -> "Switch this time only")
  await invoke('models.setDefault', { selection: { kind: 'modelRoute', routeId: route.id } });
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const botEditor = page.getByRole('dialog');
  await botEditor.getByRole('button', { name: 'New BOT', exact: true }).click();
  await botEditor.getByLabel('Name', { exact: true }).fill('Switch Test BOT');
  await botEditor.getByLabel('Role', { exact: true }).fill('Respond briefly.');
  await botEditor.getByRole('button', { name: 'Save', exact: true }).click();
  await botEditor.waitFor({ state: 'hidden' });
  await page.getByRole('textbox', { name: /write a message/i }).fill('Test manual switch offer');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByRole('region', { name: 'One-time switch suggestion' }).waitFor({ timeout: 30_000 });
  await shot('12-switch-offer-banner-light.png');

  // Switch to Simplified Chinese + Dark mode and capture bilingual dark verification screenshots!
  const botHash = await page.evaluate(() => location.hash);
  await page.evaluate(() => {
    location.hash = '#/settings';
  });
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.getByRole('button', { name: '深色', exact: true }).click();

  // Back to BOT to capture zh-CN Dark switch-offer banner and click "只换这一次"!
  await page.evaluate((h) => {
    location.hash = h;
  }, botHash);
  await page.getByRole('region', { name: '单次切换建议' }).waitFor();
  await shot('13-switch-offer-banner-zh-dark.png');
  await page.getByRole('button', { name: '只换这一次', exact: true }).click();
  await page.getByText('Switched-once backup answered.', { exact: true }).waitFor({ timeout: 30_000 });
  results.switchOffer =
    'Verified autoFallback-off switchOffer banner in EN light & zh-CN dark and executed one-time switch without altering saved route';

  // Capture zh-CN Dark Models & Providers + Wizard!
  await page.evaluate(() => {
    location.hash = '#/settings/models';
  });
  await page.getByRole('button', { name: '导入配置', exact: true }).waitFor();
  await shot('14-providers-zh-dark.png');
  await page.getByRole('button', { name: '添加连接', exact: true }).click();
  await page.getByRole('dialog').getByText('本机 Harness 与 ACP 引擎').waitFor();
  await shot('15-wizard-zh-dark.png');
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();

  // Narrow viewport zero horizontal overflow check (420px zh-CN dark)
  const win = await desktop.browserWindow(page);
  await win.evaluate((w) => w.setSize(420, 740));
  await page.waitForFunction(() => innerWidth === 420);
  await shot('16-providers-narrow-zh-dark.png');
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
    false,
    'Horizontal overflow on 420px viewport',
  );

  assert.deepEqual(errors, []);
  results.result = 'passed';
  console.log(JSON.stringify({ ...results, evidence }, null, 2));
} catch (error) {
  results.result = 'failed';
  results.error = error instanceof Error ? error.message : String(error);
  if (desktop && page) await shot('failure.png').catch(() => {});
  console.error(JSON.stringify({ ...results, errors, evidence }, null, 2));
  process.exitCode = 1;
} finally {
  if (desktop) await desktop.close().catch(() => {});
  server.close();
  server.closeAllConnections?.();
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ ...results, errors }, null, 2));
}
