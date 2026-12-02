import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron } from 'playwright';

const app = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-provider-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-provider-profile-'));
const localCodex = await mkdtemp(join(tmpdir(), 'tidehand-provider-codex-'));
await mkdir(evidence, { recursive: true });
const requests = [];
const provider = createServer(async (request, response) => {
  const url = request.url ?? '';
  if (request.method === 'GET' && url.endsWith('/models')) {
    if (url.startsWith('/unavailable/')) return response.writeHead(404).end();
    if (url.startsWith('/key/') && request.headers.authorization !== 'Bearer fixture-key')
      return response.writeHead(401).end();
    return response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        data: [{ id: 'fixture-model', name: 'Fixture model' }],
      }),
    );
  }
  if (request.method !== 'POST') return response.writeHead(404).end();
  const parts = [];
  for await (const part of request) parts.push(part);
  const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
  requests.push({ url, body, authorization: request.headers.authorization, key: request.headers['x-api-key'] });
  if (url.startsWith('/key/') && request.headers.authorization !== 'Bearer fixture-key')
    return response.writeHead(401).end();
  const answer = 'Provider fixture answered.';
  if (url.endsWith('/responses')) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const message = { type: 'message', id: 'item', role: 'assistant', status: 'in_progress', content: [] };
    const complete = {
      ...message,
      status: 'completed',
      content: [{ type: 'output_text', text: answer, annotations: [] }],
    };
    for (const event of [
      { type: 'response.output_item.added', output_index: 0, item: message },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: answer },
      { type: 'response.output_item.done', output_index: 0, item: complete },
      { type: 'response.completed', response: { id: 'response', status: 'completed', output: [complete] } },
    ])
      response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    return response.end();
  }
  if (url.endsWith('/messages')) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      {
        type: 'message_start',
        message: {
          id: 'message',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
          stop_reason: null,
          stop_sequence: null,
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ])
      response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    return response.end();
  }
  if (!url.endsWith('/chat/completions')) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta, finish_reason = null) =>
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        '\n\n',
    );
  chunk({ role: 'assistant', content: 'Provider fixture answered.' });
  chunk({}, 'stop');
  response.end('data: [DONE]\n\n');
});
await new Promise((done, reject) => {
  provider.once('error', reject);
  provider.listen(0, '127.0.0.1', done);
});
const baseUrl = 'http://127.0.0.1:' + provider.address().port;
let desktop;
let page;
const errors = [];
const results = {};
const legacyPath = process.env.TIDEHAND_LEGACY_APP;

async function open(executablePath, userData) {
  const env = { ...process.env, CODEX_HOME: localCodex, HOME: localCodex, PATH: '/usr/bin:/bin' };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath,
    env,
    args: [`--tidehand-test-data=${userData}`, '--use-mock-keychain'],
  });
  page = await desktop.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForFunction(() => typeof window.tidehand?.invoke === 'function');
  await page.evaluate(() => {
    window.runtimeEvents = [];
    window.tidehand.subscribe((event) => {
      if (event.runtime) window.runtimeEvents.push(event.runtime);
    });
  });
}

async function invoke(command, payload = {}) {
  const result = await page.evaluate(([name, input]) => window.tidehand.invoke(name, input), [command, payload]);
  assert.equal(result.ok, true, command + ' ' + JSON.stringify(result));
  return result.value;
}

async function settings() {
  await page.evaluate(() => (location.hash = '#/settings/models'));
  await page.getByRole('button', { name: 'Add connection', exact: true }).waitFor();
}

async function add() {
  await page.getByRole('button', { name: 'Add connection', exact: true }).click();
  return page.getByRole('dialog');
}

async function choose(dialog, term, name) {
  await dialog.getByRole('searchbox').fill(term);
  await dialog.getByRole('button', { name }).click();
}

async function screenshot(name) {
  await page.screenshot({ path: join(evidence, name), animations: 'disabled', scale: 'css' });
}

async function saveCustom({ url, name, key, missing, protocol }) {
  const dialog = await add();
  await dialog.getByRole('button', { name: 'Custom provider', exact: true }).click();
  await dialog.getByLabel('Endpoint URL', { exact: true }).fill(url);
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  if (key) await dialog.getByLabel('API Key', { exact: true }).fill(key);
  if (protocol) {
    await dialog.getByLabel('API format').click();
    await dialog.locator(`.select-menu-popover [role="option"][data-value="${protocol}"]`).click();
  }
  assert.equal(await dialog.getByText('Runtime executable', { exact: true }).count(), 0);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  if (missing) {
    await dialog
      .getByRole('alert')
      .getByText(/did not return this model or a model directory/)
      .waitFor();
    await dialog.getByLabel('Model ID', { exact: true }).fill('fixture-model');
    await dialog.getByRole('button', { name: 'Add model', exact: true }).click();
  }
  await dialog.getByRole('checkbox', { name: /fixture-model/ }).waitFor();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  return (await invoke('models.list')).connections.find((item) => item.name === name);
}

async function send(connection, marker) {
  await invoke('models.setDefault', {
    selection: { kind: 'direct', connectionId: connection.id, modelId: 'fixture-model' },
  });
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: 'New BOT', exact: true }).click();
  await editor.getByLabel('Name', { exact: true }).fill(marker);
  await editor.getByLabel('Role', { exact: true }).fill('Respond from the chosen connection.');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('textbox', { name: /write a message/i }).fill(marker);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByText('Provider fixture answered.', { exact: true }).waitFor();
  assert(requests.some((item) => JSON.stringify(item.body).includes(marker)));
}

try {
  await open(app, profile);
  await settings();
  const installed = join(profile, 'workspace', 'model-runtimes', 'installed');
  await assert.rejects(access(installed), { code: 'ENOENT' });
  assert.equal((await invoke('models.runtimeStatus', { kind: 'codex' })).phase, 'idle');
  assert.equal((await invoke('models.runtimeStatus', { kind: 'pi' })).phase, 'idle');
  let dialog = await add();
  assert.equal(await dialog.locator('.provider-grid:not(.harness-grid) button').count(), 66);
  await screenshot('01-provider-gallery.png');
  await choose(dialog, 'codex', /^OpenAI/);
  const localButton = dialog.getByRole('button', { name: /Reuse local Codex account/ });
  await localButton.click();
  await dialog
    .getByRole('alert')
    .getByText(/No local (?:Codex|CLI) account was found/)
    .waitFor();
  await dialog.getByRole('button', { name: /Sign in with ChatGPT subscription/ }).waitFor();
  await screenshot('02-codex-no-account.png');
  await writeFile(join(localCodex, 'auth.json'), '{}', { mode: 0o600 });
  await localButton.click();
  await dialog
    .getByRole('alert')
    .getByText(/Sign in to the original (?:account in Codex|local account)/)
    .waitFor({ timeout: 180_000 });
  const codexRuntime = await invoke('models.runtimeStatus', { kind: 'codex' });
  assert.deepEqual(codexRuntime, { kind: 'codex', phase: 'ready', source: 'managed', version: '0.172.0' });
  await screenshot('03-codex-expired.png');
  await desktop.evaluate(({ shell }) => {
    shell.openExternal = async (value) => {
      globalThis.tidehandTestOpenedHost = new URL(value).hostname;
    };
  });
  await dialog.getByRole('button', { name: /Sign in with ChatGPT subscription/ }).click();
  await dialog.getByText('Waiting for browser sign-in').waitFor();
  const officialHost = await desktop.evaluate(() => globalThis.tidehandTestOpenedHost);
  assert(['auth.openai.com', 'chatgpt.com'].includes(officialHost));
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.getByRole('button', { name: /Use an OpenAI API key/ }).click();
  await dialog.getByLabel('API Key', { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel('Endpoint URL', { exact: true }).count(), 0);
  assert.equal(await dialog.getByText('Runtime executable', { exact: true }).count(), 0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  results.codex =
    'Clean package downloaded and activated official Codex 0.172.0; missing and invalid account recovery and official sign-in entry verified';

  dialog = await add();
  await choose(dialog, 'LM Studio', /^LM Studio/);
  const address = dialog.getByLabel('Endpoint URL', { exact: true });
  assert.equal(await address.inputValue(), 'http://127.0.0.1:1234/v1');
  assert.equal(await dialog.getByLabel('API Key', { exact: true }).count(), 0);
  await address.fill(baseUrl + '/local/v1');
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByRole('checkbox', { name: /fixture-model/ }).waitFor();
  await screenshot('04-local-models.png');
  await desktop.evaluate(({ session }) =>
    session.defaultSession.webRequest.onBeforeRequest(
      {
        urls: ['https://github.com/earendil-works/pi/releases/download/*'],
      },
      (_details, callback) => callback({ cancel: true }),
    ),
  );
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog
    .getByRole('alert')
    .getByText(/Could not download the model runtime/)
    .waitFor({ timeout: 40_000 });
  assert.equal(await dialog.getByRole('checkbox', { name: /fixture-model/ }).isChecked(), true);
  await screenshot('04b-offline-retry.png');
  await desktop.evaluate(({ session }) => session.defaultSession.webRequest.onBeforeRequest(null));
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 120_000 });
  assert.deepEqual(await invoke('models.runtimeStatus', { kind: 'pi' }), {
    kind: 'pi',
    phase: 'ready',
    source: 'managed',
    version: '1.6.1',
  });
  const found = await invoke('models.list');
  const local = found.connections.find((item) => item.presetId === 'lmstudio');
  assert(local);
  assert.deepEqual(found.selection, { kind: 'direct', connectionId: local.id, modelId: 'fixture-model' });
  assert.equal(local.executable, undefined);
  await send(local, 'NEW LOCAL MODEL');
  results.local =
    'Offline failure preserved the selected model; retry downloaded and activated official Pi 1.6.1, then local endpoint streamed in the BOT';

  await settings();
  const keyed = await saveCustom({ url: baseUrl + '/key/v1', name: 'Keyed fixture', key: 'fixture-key' });
  assert.equal(keyed.hasCredential, true);
  await send(keyed, 'NEW KEYED MODEL');
  assert(
    requests.some((item) => item.url === '/key/v1/chat/completions' && item.authorization === 'Bearer fixture-key'),
  );
  await settings();
  const offline = await saveCustom({
    url: baseUrl + '/unavailable/v1',
    name: 'Manually configured fixture',
    missing: true,
  });
  await send(offline, 'MANUAL MODEL AFTER DISCOVERY ERROR');
  await settings();
  const responses = await saveCustom({
    url: baseUrl + '/responses/v1',
    name: 'Responses fixture',
    key: 'fixture-key',
    protocol: 'openai-responses',
  });
  await send(responses, 'NEW RESPONSES MODEL');
  assert(
    requests.some(
      (item) =>
        item.url === '/responses/v1/responses' &&
        item.authorization === 'Bearer fixture-key' &&
        item.body.store === false,
    ),
  );
  await settings();
  const messages = await saveCustom({
    url: baseUrl + '/messages',
    name: 'Messages fixture',
    key: 'fixture-key',
    protocol: 'anthropic-messages',
  });
  await send(messages, 'NEW ANTHROPIC MODEL');
  assert(
    requests.some((item) => item.url === '/messages/v1/messages' && item.key === 'fixture-key' && !item.authorization),
  );
  results.custom = 'Authenticated Chat, Responses and Messages inference; 404 recovered through manual model ID';

  await settings();
  await page.getByRole('button', { name: /Keyed fixture/ }).click();
  await screenshot('06a-provider-detail.png');
  await page.getByRole('tab', { name: /Model catalogue/ }).click();
  await page
    .getByRole('list', { name: 'Model', exact: true })
    .getByRole('button', { name: /fixture-model/ })
    .click();
  let details = page.getByRole('dialog');
  await details.getByLabel('Name', { exact: true }).fill('Configured display name');
  await details.getByLabel('Context window', { exact: true }).fill('123456');
  await screenshot('06b-model-details.png');
  await details.getByRole('button', { name: 'Save', exact: true }).click();
  await details.waitFor({ state: 'hidden' });
  await page.getByRole('switch', { name: /Show in model picker/ }).click();
  await page.waitForFunction(
    async (id) =>
      (await window.tidehand.invoke('models.list')).value.models.some(
        (row) => row.connectionId === id && row.id === 'fixture-model' && row.hidden,
      ),
    keyed.id,
  );
  await page.getByRole('button', { name: 'Refresh catalogue', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Completed' }).waitFor();
  const modified = (await invoke('models.list')).models.find(
    (row) => row.connectionId === keyed.id && row.id === 'fixture-model',
  );
  assert.equal(modified.name, 'Configured display name');
  assert.equal(modified.contextWindow, 123456);
  assert.equal(modified.hidden, true);
  await screenshot('06-model-catalogue.png');
  await page.getByRole('switch', { name: /Show in model picker/ }).click();

  const importFile = join(profile, 'provider-import-fixture.json');
  await writeFile(
    importFile,
    JSON.stringify({
      kind: 'custom',
      name: 'JSON fixture connection',
      endpoints: [{ baseUrl: baseUrl + '/json/v1', protocol: 'openai-chat', models: [{ id: 'fixture-model' }] }],
    }),
  );
  await desktop.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, importFile);
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  details = page.getByRole('dialog');
  await details.getByRole('button', { name: 'JSON file', exact: true }).click();
  await details.getByRole('button', { name: 'Choose JSON file', exact: true }).click();
  await details.getByRole('checkbox', { name: 'JSON fixture connection', exact: true }).waitFor();
  assert(!(await invoke('models.list')).connections.some((item) => item.name === 'JSON fixture connection'));
  await screenshot('07-import-preview.png');
  await details.getByRole('button', { name: 'Import selected providers', exact: true }).click();
  await details
    .getByRole('status')
    .filter({ hasText: /^Imported$/ })
    .waitFor();
  assert((await invoke('models.list')).connections.some((item) => item.name === 'JSON fixture connection'));
  await details.getByRole('button', { name: 'Close', exact: true }).click();
  results.management =
    'Model metadata and visibility survive a directory refresh; JSON file preview made zero writes until confirmation';

  await settings();
  const windowHandle = await desktop.browserWindow(page);
  await windowHandle.evaluate((window) => window.setSize(390, 650));
  await page.waitForFunction(() => innerWidth === 390);
  dialog = await add();
  await screenshot('05-provider-gallery-narrow.png');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await desktop.close();
  desktop = undefined;
  await open(app, profile);
  await page.waitForFunction(
    async () => (await window.tidehand.invoke('models.runtimeStatus', { kind: 'pi' })).value?.phase === 'ready',
  );
  assert.equal(await page.evaluate(() => window.runtimeEvents.some((event) => event.phase === 'downloading')), false);
  await desktop.close();
  desktop = undefined;

  if (legacyPath) {
    const legacyProfile = await mkdtemp(join(tmpdir(), 'tidehand-provider-upgrade-'));
    assert(process.env.TIDEHAND_PI_EXECUTABLE, 'A Pi executable is needed to seed the previous release');
    await open(resolve(legacyPath), legacyProfile);
    const previous = await invoke('models.saveConnection', {
      kind: 'pi',
      name: 'Before the upgrade',
      baseUrl: baseUrl + '/legacy/v1',
      executable: process.env.TIDEHAND_PI_EXECUTABLE,
      apiKey: 'legacy-fixture-key',
    });
    await invoke('models.refreshCatalog', { connectionId: previous.id });
    await invoke('models.test', { connectionId: previous.id, modelId: 'fixture-model' });
    const route = await invoke('models.saveRoute', {
      name: 'Saved before upgrade',
      kind: 'modelRoute',
      strategy: 'order',
      candidates: [{ connectionId: previous.id, modelId: 'fixture-model' }],
    });
    const bundled = await invoke('models.saveConnection', {
      kind: 'pi',
      name: 'Used the bundled runtime',
      baseUrl: baseUrl + '/bundled/v1',
      apiKey: 'bundled-fixture-key',
    });
    await invoke('models.refreshCatalog', { connectionId: bundled.id });
    await invoke('models.test', { connectionId: bundled.id, modelId: 'fixture-model' });
    await invoke('models.setDefault', { selection: { kind: 'modelRoute', routeId: route.id } });
    const before = await invoke('models.list');
    await desktop.close();
    desktop = undefined;
    await open(app, legacyProfile);
    const after = await invoke('models.list');
    assert.deepEqual(after.selection, before.selection);
    assert.deepEqual(
      after.routes.find((item) => item.id === route.id),
      before.routes.find((item) => item.id === route.id),
    );
    const restored = after.connections.find((item) => item.id === previous.id);
    assert.equal(restored.version, previous.version);
    assert.equal(restored.executable, previous.executable);
    assert.equal(restored.hasCredential, true);
    await send(restored, 'LEGACY CONNECTION STILL WORKS');
    assert(
      requests.some((item) => item.url.startsWith('/legacy/') && item.authorization === 'Bearer legacy-fixture-key'),
    );
    const migrated = after.connections.find((item) => item.id === bundled.id);
    assert.equal(migrated.executable, undefined);
    assert.equal(migrated.hasCredential, true);
    await page.waitForFunction(
      async () => (await window.tidehand.invoke('models.runtimeStatus', { kind: 'pi' })).value?.phase === 'ready',
      undefined,
      { timeout: 120_000 },
    );
    await send(migrated, 'BUNDLED CONNECTION STILL WORKS');
    assert(
      requests.some((item) => item.url.startsWith('/bundled/') && item.authorization === 'Bearer bundled-fixture-key'),
    );
    results.upgrade =
      'Opened a profile written by the previous installer and retained IDs, route, model, default and runtime override';
  }
  assert.deepEqual(errors, []);
  results.result = 'passed';
  console.log(JSON.stringify({ ...results, evidence }, null, 2));
} catch (error) {
  results.result = 'failed';
  results.error = error instanceof Error ? error.message : String(error);
  if (desktop && page) await screenshot('failure.png').catch(() => {});
  console.error(JSON.stringify({ ...results, errors, evidence }, null, 2));
  process.exitCode = 1;
} finally {
  if (desktop) await desktop.close().catch(() => {});
  provider.close();
  provider.closeAllConnections();
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ ...results, errors }, null, 2));
}
