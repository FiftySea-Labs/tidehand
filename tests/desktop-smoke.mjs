import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-desktop-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-desktop-profile-'));
await mkdir(evidence, { recursive: true });
const requests = [];
const provider = createServer(async (request, response) => {
  if (request.method === 'GET' && ['/v1/models', '/backup/v1/models'].includes(request.url)) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model', owned_by: 'fixture' }] }),
    );
    return;
  }
  if (request.method !== 'POST' || !['/v1/chat/completions', '/backup/v1/chat/completions'].includes(request.url)) {
    response.writeHead(404).end();
    return;
  }
  const pieces = [];
  for await (const piece of request) pieces.push(piece);
  const payload = JSON.parse(Buffer.concat(pieces).toString('utf8'));
  requests.push({ ...payload, endpoint: request.url });
  if (request.url === '/v1/chat/completions' && JSON.stringify(payload.messages).includes('KNOWN-QUOTA-REJECTION')) {
    response.writeHead(429, { 'content-type': 'application/json' });
    response.end('{"error":{"message":"Fixture quota exhausted"}}');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let ordinal = 0;
  function chunk(delta, finish_reason = null) {
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'fixture-' + requests.length,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture-model',
          choices: [{ index: 0, delta, finish_reason }],
          fixture: ++ordinal,
        }) +
        '\n\n',
    );
  }
  const latest = payload.messages.at(-1);
  const tools = payload.tools?.map((item) => item.function) ?? [];
  const fixtureTool =
    latest?.role !== 'tool' &&
    (String(latest?.content).includes('ACCEPTANCE_EXECUTE_FIXTURE')
      ? tools.find((item) => item.description?.includes('desktop acceptance fixture'))
      : String(latest?.content).includes('Call the tidehand_0 tool once.')
        ? tools.find((item) => item.name === 'tidehand_0')
        : undefined);
  chunk({ role: 'assistant', content: '' });
  if (latest?.role === 'user' && latest.content === 'ACCEPTANCE-STOP-STREAM') {
    chunk({ content: 'Streaming until stopped.' });
    const finish = setTimeout(() => {
      chunk({}, 'stop');
      response.end('data: [DONE]\n\n');
    }, 8000);
    response.once('close', () => clearTimeout(finish));
    return;
  }
  if (fixtureTool) {
    chunk({
      tool_calls: [
        { index: 0, id: 'call_fixture', type: 'function', function: { name: fixtureTool.name, arguments: '{}' } },
      ],
    });
    chunk({}, 'tool_calls');
  } else {
    chunk({ content: 'Fixture answer.' });
    chunk({}, 'stop');
  }
  response.end('data: [DONE]\n\n');
});
await new Promise((resolve, reject) => {
  provider.once('error', reject);
  provider.listen(0, '127.0.0.1', resolve);
});

let desktop;
let primaryModel;
const errors = [];
const facts = {};
async function open() {
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: executable,
    env: environment,
    args: [`--tidehand-test-data=${profile}`],
  });
  const page = await desktop.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  return page;
}

async function invoke(page, action, input = {}) {
  const result = await page.evaluate(([name, body]) => window.tidehand.invoke(name, body), [action, input]);
  assert.equal(result.ok, true, `${action}: ${JSON.stringify(result)}`);
  return result.value;
}

async function poll(check, message, timeout = 35_000) {
  const end = Date.now() + timeout;
  let latest;
  while (Date.now() < end) {
    latest = await check();
    if (latest) return latest;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message + ': ' + JSON.stringify(latest));
}

async function go(page, path) {
  await page.evaluate((value) => {
    location.hash = '/' + value;
  }, path);
}

async function settled(page, id) {
  const run = await poll(async () => {
    const row = await invoke(page, 'runs.get', { runId: id });
    return ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(row.status) && row;
  }, 'Run did not settle');
  assert.equal(run.status, 'succeeded', JSON.stringify(run));
  return run;
}

async function screenshot(page, name, size) {
  if (size) {
    const win = await desktop.browserWindow(page);
    await win.evaluate((window, [width, height]) => window.setSize(width, height), size);
    await page.waitForFunction(([width]) => Math.abs(innerWidth - width) <= 2, size);
  }
  await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
}

async function effectiveAppRegionAt(page, x, y) {
  return page.evaluate(
    ([px, py]) => {
      let region = 'none';
      const visit = (node) => {
        if (!(node instanceof Element)) return;
        const style = getComputedStyle(node);
        if (style.display === 'none') return;
        if (style.visibility !== 'hidden') {
          const rect = node.getBoundingClientRect();
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            px >= rect.left &&
            px <= rect.right &&
            py >= rect.top &&
            py <= rect.bottom
          ) {
            const value = (
              style.getPropertyValue('-webkit-app-region') ||
              style.getPropertyValue('app-region') ||
              ''
            ).trim();
            if (value === 'drag' || value === 'no-drag') region = value;
          }
        }
        for (const child of node.children) visit(child);
      };
      visit(document.body);
      return region;
    },
    [x, y],
  );
}

async function assertToggleClickableAndGeometry(page, expectedCollapsedRect) {
  const info = await page.locator('.workspace-sidebar-toggle').evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    return {
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      transform: style.transform,
      transitionProperty: style.transitionProperty,
      transitionDuration: style.transitionDuration,
    };
  });
  assert.equal(
    info.transform,
    'none',
    'Sidebar toggle must not use CSS transform so Electron no-drag hit-testing stays aligned',
  );
  assert.match(info.transitionProperty, /\bleft\b/);
  assert.match(info.transitionProperty, /\btop\b/);
  const cx = info.rect.left + info.rect.width / 2;
  const cy = info.rect.top + info.rect.height / 2;
  assert.equal(
    await effectiveAppRegionAt(page, cx, cy),
    'no-drag',
    `Sidebar toggle at (${cx}, ${cy}) must resolve to no-drag`,
  );
  if (expectedCollapsedRect) {
    assert(
      Math.abs(info.rect.left - expectedCollapsedRect.left) <= 1.5,
      `Collapsed toggle left (${info.rect.left}) must align with brand emblem (${expectedCollapsedRect.left})`,
    );
    assert(
      Math.abs(info.rect.top - expectedCollapsedRect.top) <= 1.5,
      `Collapsed toggle top (${info.rect.top}) must align with brand emblem (${expectedCollapsedRect.top})`,
    );
    assert(info.rect.top >= 46, `Collapsed toggle top (${info.rect.top}) must stay cleanly below macOS traffic lights`);
  }
  return info.rect;
}

try {
  let page = await open();
  const settings = await invoke(page, 'settings.get');
  assert.equal(settings.scheduleRunning, true);
  assert(settings.dataPath.includes(profile));
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const denied = await page.evaluate(() => window.tidehand.invoke('not-a-real-command'));
  assert.equal(denied.error.code, 'ACTION_UNAVAILABLE');
  facts.electron = await invoke(page, 'settings.diagnostics');
  await screenshot(page, '01-empty-light.png');
  if (process.env.TIDEHAND_PI_EXECUTABLE) {
    const model = (primaryModel = await invoke(page, 'models.saveConnection', {
      kind: 'pi',
      name: 'Local test model',
      executable: process.env.TIDEHAND_PI_EXECUTABLE,
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
    }));
    await invoke(page, 'models.refreshCatalog', { connectionId: model.id });
    await invoke(page, 'models.test', { connectionId: model.id, modelId: 'fixture-model', verifyTools: true });
    await invoke(page, 'models.setDefault', {
      selection: { kind: 'direct', connectionId: model.id, modelId: 'fixture-model' },
    });
    facts.adapter = 'Real Pi CLI with an isolated loopback API fixture';
  } else {
    facts.adapter = 'Model verification skipped because TIDEHAND_PI_EXECUTABLE was absent';
  }
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'New BOT', exact: true }).click();
  await page.getByLabel(/^name$/i).fill('Acceptance BOT');
  await page.getByLabel(/^role$/i).fill('Check the current input.');
  await page.getByRole('button', { name: /^save$/i }).click();
  const bots = await poll(async () => {
    const result = await invoke(page, 'bots.list');
    const items = Array.isArray(result) ? result : result.items;
    return items?.some((bot) => bot.name === 'Acceptance BOT') && items;
  }, 'BOT creation did not persist');
  const bot = bots.find((item) => item.name === 'Acceptance BOT');
  facts.botId = bot.id;
  const botPath = 'bots/' + bot.id;
  await go(page, botPath);
  const composer = page.getByRole('textbox', { name: /write a message/i });
  await composer.waitFor();
  if (process.env.TIDEHAND_PI_EXECUTABLE) {
    await composer.fill('MANUAL-BOT-HISTORY');
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.getByText('Fixture answer.', { exact: true }).first().waitFor();
    await composer.fill('ACCEPTANCE-STOP-STREAM');
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.getByText('Streaming until stopped.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    const stopped = await poll(
      async () =>
        (await invoke(page, 'runs.list')).find(
          (run) =>
            run.request.input?.text === 'ACCEPTANCE-STOP-STREAM' &&
            ['cancelled', 'interrupted', 'succeeded'].includes(run.status),
        ),
      'Streaming run did not stop',
    );
    assert.equal(stopped.status, 'cancelled');
    facts.stoppedRun = stopped.id;
  }
  const botTitle = page.getByRole('heading', { level: 1 }).getByRole('button', { name: bot.name });
  const botDetails = page.getByRole('complementary', { name: 'BOT details' });
  const navigation = page.locator('#workspace-navigation');
  await botDetails.waitFor();
  await screenshot(page, '02-bot-light.png');
  const brandRect = await page.locator('.brand-emblem').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });
  const expandedBotToggleRect = await assertToggleClickableAndGeometry(page);
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(
    ([targetLeft, targetTop]) => {
      const rect = document.querySelector('.workspace-sidebar-toggle')?.getBoundingClientRect();
      return !!rect && Math.abs(rect.left - targetLeft) <= 1.5 && Math.abs(rect.top - targetTop) <= 1.5;
    },
    [brandRect.left, brandRect.top],
  );
  const collapsedBotToggleRect = await assertToggleClickableAndGeometry(page, brandRect);
  assert(
    collapsedBotToggleRect.left < expandedBotToggleRect.left - 150,
    'Toggle should move left into the brand icon slot on collapse',
  );
  await screenshot(page, '21-bot-sidebar-collapsed.png');
  await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.app-shell')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(
    ([targetLeft, targetTop]) => {
      const rect = document.querySelector('.workspace-sidebar-toggle')?.getBoundingClientRect();
      return !!rect && Math.abs(rect.left - targetLeft) <= 2 && Math.abs(rect.top - targetTop) <= 1.5;
    },
    [expandedBotToggleRect.left, expandedBotToggleRect.top],
  );
  await assertToggleClickableAndGeometry(page);
  await screenshot(page, '13-bot-two-columns.png', [940, 720]);
  await navigation.waitFor();
  await botDetails.waitFor({ state: 'hidden' });
  await botTitle.click();
  await botDetails.waitFor();
  await screenshot(page, '03-bot-narrow.png', [360, 540]);
  await navigation.waitFor({ state: 'hidden' });
  await botDetails.waitFor({ state: 'hidden' });
  await botTitle.click();
  await botDetails.waitFor();
  await screenshot(page, '14-bot-narrow-inspector.png');
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await botDetails.waitFor({ state: 'hidden' });
  await navigation.waitFor();
  await screenshot(page, '15-bot-narrow-navigation.png');
  const workspaceMenu = navigation.getByRole('button', { name: 'Workspace', exact: true });
  await workspaceMenu.click();
  await navigation.getByRole('link', { name: 'Schedules', exact: true }).waitFor();
  await screenshot(page, '16-workspace-menu.png');
  await workspaceMenu.click();
  await page.keyboard.press('Escape');
  await navigation.waitFor({ state: 'hidden' });
  await botTitle.click();
  await botDetails.waitFor();
  await page.keyboard.press('Escape');
  await botDetails.waitFor({ state: 'hidden' });
  assert.equal(await botTitle.evaluate((button) => button === document.activeElement), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await screenshot(page, '04-bot-restored-width.png', [1440, 900]);
  const conversations = page.getByRole('button', { name: 'Conversations', exact: true });
  await conversations.click();
  if (process.env.TIDEHAND_PI_EXECUTABLE) {
    const session = page.getByRole('dialog').locator('.session-entry[aria-current="true"]');
    await session.waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'New conversation', exact: true }).click();
    await page.waitForFunction(() => location.hash.endsWith('/new'));
    await conversations.click();
    await page.getByRole('dialog').locator('.session-entry').first().click();
    await page.getByText('MANUAL-BOT-HISTORY', { exact: true }).waitFor();
  } else {
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  }
  facts.workspace = 'Three-, two- and one-column layouts and mutually exclusive overlays';
  await page.getByRole('button', { name: 'Memory', exact: true }).click();
  await page.getByRole('button', { name: /add memory/i }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel(/^memory$/i).fill('BOT-ONLY-PREFERENCE');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('BOT-ONLY-PREFERENCE', { exact: true }).waitFor();
  await go(page, 'flows');
  await page.getByRole('button', { name: /new flow/i }).click();
  await page.getByLabel(/^name$/i).fill('Acceptance Flow');
  await page.getByLabel(/^goal$/i).fill('Process only the current input.');
  await page.getByLabel(/^instructions$/i).fill('Return a short answer.');
  await page.getByRole('button', { name: /^save$/i }).click();
  await page.waitForFunction(() => document.activeElement?.closest('label')?.textContent.includes('Expected output'));
  await page.getByLabel(/^expected output$/i).fill('Short text.');
  await page.getByRole('button', { name: /^save$/i }).click();
  const task = await poll(
    async () => (await invoke(page, 'flows.list')).find((item) => item.name === 'Acceptance Flow'),
    'Flow creation did not persist',
  );
  facts.flowId = task.id;
  const taskPath = 'flows/' + task.id;
  const taskDetails = page.getByRole('complementary', { name: 'Flow details' });
  await page.getByRole('heading', { name: 'Run history', exact: true }).waitFor();
  await taskDetails.getByText('Process only the current input.', { exact: true }).waitFor();
  await navigation.getByRole('button', { name: 'BOTs', exact: true }).click();
  await botTitle.waitFor();
  await navigation.getByRole('button', { name: 'Flows', exact: true }).click();
  await navigation.getByRole('link', { name: new RegExp(task.name) }).waitFor();
  await page.getByRole('heading', { name: 'Run history', exact: true }).waitFor();
  await navigation.getByRole('button', { name: 'Search', exact: true }).click();
  const workspaceSearch = page.getByRole('dialog').getByRole('searchbox');
  await workspaceSearch.fill(bot.name);
  await workspaceSearch.press('Enter');
  await botTitle.waitFor();
  await navigation.getByRole('button', { name: 'Flows', exact: true }).click();
  await taskDetails.waitFor();
  await assertToggleClickableAndGeometry(page);
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(
    ([targetLeft, targetTop]) => {
      const rect = document.querySelector('.workspace-sidebar-toggle')?.getBoundingClientRect();
      return !!rect && Math.abs(rect.left - targetLeft) <= 1.5 && Math.abs(rect.top - targetTop) <= 1.5;
    },
    [brandRect.left, brandRect.top],
  );
  await assertToggleClickableAndGeometry(page, brandRect);
  await screenshot(page, '22-task-sidebar-collapsed.png');
  await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.app-shell')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(
    ([targetLeft, targetTop]) => {
      const rect = document.querySelector('.workspace-sidebar-toggle')?.getBoundingClientRect();
      return !!rect && Math.abs(rect.left - targetLeft) <= 2 && Math.abs(rect.top - targetTop) <= 1.5;
    },
    [expandedBotToggleRect.left, expandedBotToggleRect.top],
  );
  await assertToggleClickableAndGeometry(page);
  if (process.env.TIDEHAND_PI_EXECUTABLE) {
    await page.getByRole('button', { name: 'Run flow', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Run flow', exact: true }).click();
    const manual = await poll(
      async () =>
        (await invoke(page, 'flows.history', { flowId: task.id })).find((run) => run.request.trigger === 'flow_manual'),
      'Manual Flow run was not queued',
    );
    assert.match((await settled(page, manual.id)).text, /Fixture answer/);
    await page.waitForFunction((path) => location.hash === '#/' + path, taskPath + '/runs/' + manual.id);
    const result = page.locator('.flow-result');
    await result.getByText('Fixture answer.', { exact: true }).waitFor();
    await screenshot(page, '05-task-light.png');
    await result.getByRole('link', { name: 'Run details', exact: true }).click();
    await page.getByRole('link', { name: 'Run again', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Run flow', exact: true }).click();
    const rerun = await poll(
      async () => (await invoke(page, 'flows.history', { flowId: task.id })).find((run) => run.id !== manual.id),
      'Flow rerun was not queued',
    );
    assert.match((await settled(page, rerun.id)).text, /Fixture answer/);
    await page
      .locator('.flow-runs a[href$="/' + manual.id + '"]')
      .first()
      .click();
    await page.waitForFunction((path) => location.hash === '#/' + path, taskPath + '/runs/' + manual.id);
    await result.getByRole('link', { name: 'Run details', exact: true }).waitFor();
    facts.taskRun = manual.id;
    facts.taskRerun = rerun.id;
  } else {
    await screenshot(page, '05-task-light.png');
  }
  await taskDetails.getByRole('button', { name: 'New schedule', exact: true }).click();
  await page.waitForFunction((flowId) => location.hash.endsWith('/new/flow/' + flowId), task.id);
  const newSchedule = page.getByRole('dialog');
  await newSchedule.getByRole('heading', { name: 'New schedule', exact: true }).waitFor();
  assert.equal(await newSchedule.getByLabel('Created for').inputValue(), 'flow:' + task.id);
  await newSchedule.getByLabel('Name', { exact: true }).fill('Schedule created in the Task inspector');
  await newSchedule.getByLabel('Time', { exact: true }).fill('18:00');
  await newSchedule.getByLabel('Enabled', { exact: true }).uncheck();
  await newSchedule.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('heading', { name: 'Schedule created in the Task inspector', exact: true }).waitFor();
  const taskSchedule = (await invoke(page, 'schedules.list')).rules.find(
    (rule) => rule.name === 'Schedule created in the Task inspector',
  );
  assert.deepEqual(taskSchedule.owner, { kind: 'flow', id: task.id });
  assert.equal(taskSchedule.enabled, false);

  const schedule = await invoke(page, 'schedules.save', {
    name: 'Acceptance schedule',
    owner: { kind: 'bot', id: bot.id },
    mode: 'bot',
    targetId: bot.id,
    instruction: 'Use only REPEAT-START.',
    timeZone: 'UTC',
    frequency: 'daily',
    time: '18:00',
  });
  if (process.env.TIDEHAND_PI_EXECUTABLE) {
    const first = await invoke(page, 'schedules.runNow', {
      id: schedule.id,
      expectedVersion: schedule.version,
      requestId: 'smoke-first',
    });
    const second = await invoke(page, 'schedules.runNow', {
      id: schedule.id,
      expectedVersion: schedule.version,
      requestId: 'smoke-second',
    });
    for (const item of [first, second]) assert.match((await settled(page, item.id)).text, /Fixture answer/);
    assert.equal(first.request.target.sessionId, second.request.target.sessionId);
    assert.equal(requests.filter((item) => JSON.stringify(item.messages).includes('REPEAT-START')).length, 2);
    const typedTrials = [];
    for (const owner of [
      { kind: 'bot', id: bot.id },
      { kind: 'flow', id: task.id },
    ]) {
      const marker = owner.kind === 'bot' ? 'TASK-SCHEDULE-FROM-BOT' : 'TASK-SELF-SCHEDULE';
      const taskRule = await invoke(page, 'schedules.save', {
        name: marker,
        owner,
        mode: 'flow',
        targetId: task.id,
        input: { marker },
        timeZone: 'UTC',
        frequency: 'daily',
        time: '18:00',
      });
      const started = await invoke(page, 'schedules.runNow', {
        id: taskRule.id,
        expectedVersion: taskRule.version,
        requestId: marker,
      });
      const completed = await settled(page, started.id);
      assert.equal(completed.request.executor.kind, 'flow');
      assert.equal(completed.request.executor.id, task.id);
      assert.equal(completed.request.origin.creator.kind, owner.kind);
      const seen = requests.filter((item) => JSON.stringify(item.messages).includes(marker));
      assert.equal(seen.length, 1);
      assert(!/MANUAL-BOT-HISTORY|BOT-ONLY-PREFERENCE/.test(JSON.stringify(seen[0].messages)));
      typedTrials.push(started.id);
    }
    assert(
      requests
        .filter((item) => JSON.stringify(item.messages).includes('REPEAT-START'))
        .every(
          (item) =>
            /BOT-ONLY-PREFERENCE/.test(JSON.stringify(item.messages)) &&
            !JSON.stringify(item.messages).includes('MANUAL-BOT-HISTORY'),
        ),
    );
    facts.scheduleTrials = [first.id, second.id, ...typedTrials];
    await go(page, taskPath);
    await taskDetails.getByRole('link', { name: /TASK-SELF-SCHEDULE/ }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    facts.scheduleControls = 'Opened from Task inspector and paused/resumed';

    await invoke(page, 'settings.updateNotifications', {
      expectedVersion: settings.version,
      notifications: { approval: false, completion: false, failure: false },
    });
    const service = await invoke(page, 'tools.save', {
      name: 'Desktop test MCP',
      command: process.execPath,
      args: [resolve('tests/fixtures/desktop-mcp.mjs')],
      cwd: profile,
    });
    const ready = await invoke(page, 'tools.testConnection', { id: service.id, expectedVersion: service.version });
    const grant = await invoke(page, 'grants.save', {
      executor: { kind: 'bot', id: bot.id },
      toolName: ready.tools[0].qualifiedName,
      access: 'write',
    });
    const needsReview = await invoke(page, 'conversations.send', {
      botId: bot.id,
      requestId: 'tool-run',
      text: 'ACCEPTANCE_EXECUTE_FIXTURE',
    });
    await poll(
      async () =>
        (await invoke(page, 'attention.list')).some(
          (item) => item.runId === needsReview.runId && item.status === 'pending',
        ),
      'Tool did not present approval',
    );
    await go(page, 'inbox');
    await page.getByRole('button', { name: 'Allow once' }).waitFor();
    await page.getByText('record_fixture', { exact: true }).waitFor();
    await page.getByText('Desktop test MCP', { exact: true }).waitFor();
    await screenshot(page, '06-approval.png');
    await page.getByRole('button', { name: 'Allow once' }).click();
    await settled(page, needsReview.runId);
    assert.equal(await readFile(join(profile, 'mcp-fixture-count.txt'), 'utf8'), 'confirmed\n');
    const receipts = await invoke(page, 'tools.receipts', { runId: needsReview.runId });
    assert.equal(receipts.filter((row) => row.status === 'confirmed').length, 1);
    await invoke(page, 'grants.revoke', { id: grant.id, expectedVersion: grant.version });
    const deniedTool = await invoke(page, 'conversations.send', {
      botId: bot.id,
      requestId: 'tool-revoked',
      text: 'ACCEPTANCE_EXECUTE_FIXTURE',
    });
    await settled(page, deniedTool.runId);
    assert.equal(await readFile(join(profile, 'mcp-fixture-count.txt'), 'utf8'), 'confirmed\n');
    facts.mcp = { approvedRun: needsReview.runId, revokedRun: deniedTool.runId, confirmedWrites: 1 };
    const backup = await invoke(page, 'models.saveConnection', {
      kind: 'pi',
      name: 'Backup provider',
      executable: process.env.TIDEHAND_PI_EXECUTABLE,
      baseUrl: `http://127.0.0.1:${provider.address().port}/backup/v1`,
    });
    await invoke(page, 'models.refreshCatalog', { connectionId: backup.id });
    await invoke(page, 'models.test', { connectionId: backup.id, modelId: 'fixture-model' });
    await go(page, 'settings/models');
    await page.getByRole('link', { name: 'Smart routing', exact: true }).click();
    await page.getByRole('button', { name: 'New route', exact: true }).click();
    const routeEditor = page.locator('.route-editor-view');
    await routeEditor.waitFor();
    await routeEditor.getByLabel('Name', { exact: true }).fill('Two-source round robin');
    const pickMenuOption = async (trigger, option) => {
      await trigger.click();
      const listbox = page.locator('.select-menu-popover[role="listbox"]').last();
      await listbox.waitFor({ state: 'visible' });
      if (typeof option === 'string') {
        await listbox.locator(`[role="option"][data-value="${option}"]`).click();
      } else {
        await listbox.getByRole('option', { name: option.label, exact: true }).click();
      }
    };
    const candidates = routeEditor.getByLabel('Available candidates');
    await pickMenuOption(candidates, { label: 'Local test model · fixture-model' });
    await pickMenuOption(candidates, { label: 'Backup provider · fixture-model' });
    await pickMenuOption(routeEditor.getByLabel('Selection strategy'), 'rotate');
    await routeEditor.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Two-source round robin', { exact: true }).waitFor();
    const route = (await invoke(page, 'models.list')).routes.find((item) => item.name === 'Two-source round robin');
    assert.equal(route.strategy, 'rotate');
    assert.deepEqual(
      route.candidates.map((item) => item.connectionId),
      [primaryModel.id, backup.id],
    );
    await screenshot(page, '09-smart-routing-en.png');

    await page.getByRole('button', { name: 'Routing map', exact: true }).click();
    await page.locator('.route-flow-map').waitFor();
    await screenshot(page, '20-routing-flow-map.png');
    await page.getByRole('button', { name: 'Hide map', exact: true }).click();

    await page.getByRole('button', { name: 'Preview routing', exact: true }).click();
    const preview = page.getByRole('dialog');
    await preview.getByRole('button', { name: 'Smart routing', exact: true }).click();
    await screenshot(page, '10-picker-en.png');
    const previewTraffic = requests.length;
    await preview.getByRole('button', { name: /Two-source round robin/ }).click();
    await preview.getByRole('button', { name: 'Preview routing', exact: true }).click();
    await preview.getByText('Local test model · fixture-model', { exact: true }).waitFor();
    assert.equal(requests.length, previewTraffic);
    await preview.getByRole('button', { name: 'Close', exact: true }).click();

    const modelRoute = { kind: 'modelRoute', routeId: route.id };
    const used = [];
    for (const [index, expected] of [primaryModel, backup].entries()) {
      const marker = 'ROUTED-TASK-' + index;
      const routedSchedule = await invoke(page, 'schedules.save', {
        name: marker,
        owner: { kind: 'flow', id: task.id },
        mode: 'flow',
        targetId: task.id,
        modelOverride: modelRoute,
        input: { marker },
        timeZone: 'UTC',
        frequency: 'daily',
        time: '18:00',
      });
      const started = await invoke(page, 'schedules.runNow', {
        id: routedSchedule.id,
        expectedVersion: routedSchedule.version,
        requestId: marker,
      });
      const completed = await settled(page, started.id);
      assert.equal(completed.actualModel.connectionId, expected.id);
      assert.equal(completed.actualModel.routingReason, 'rotate');
      const matching = requests.filter((item) => JSON.stringify(item.messages).includes(marker));
      assert.equal(matching.length, 1);
      assert.equal(matching[0].endpoint, index ? '/backup/v1/chat/completions' : '/v1/chat/completions');
      used.push(completed.actualModel.connectionName);
      if (index === 1) {
        await go(page, 'runs/' + completed.id);
        await page.locator('.run-disclosure-strip.is-audit').click();
        await page.getByText('Two-source round robin · Round robin', { exact: true }).waitFor();
        await screenshot(page, '11-routed-run.png');
      }
    }

    await go(page, botPath);
    await page.locator('.model-link').click();
    await page.waitForFunction((botId) => location.hash.endsWith('/routes/' + botId), bot.id);
    const companion = page.locator('.model-bot-highlight');
    await companion.getByRole('button', { name: 'Use workspace default', exact: true }).click();
    const override = page.getByRole('dialog');
    await override.getByRole('button', { name: 'Smart routing', exact: true }).click();
    await override.getByRole('button', { name: /Two-source round robin/ }).click();
    await override.getByRole('button', { name: 'Save', exact: true }).click();
    await companion.getByRole('button', { name: 'Two-source round robin', exact: true }).waitFor();
    assert.deepEqual((await invoke(page, 'bots.get', { id: bot.id })).selection, modelRoute);
    const recoveryRoute = await invoke(page, 'models.saveRoute', {
      name: 'Failover proof',
      kind: 'modelRoute',
      strategy: 'order',
      autoFallback: true,
      candidates: [primaryModel, backup].map((item) => ({ connectionId: item.id, modelId: 'fixture-model' })),
    });
    const failureRule = await invoke(page, 'schedules.save', {
      name: 'Failover check',
      owner: { kind: 'flow', id: task.id },
      mode: 'flow',
      targetId: task.id,
      modelOverride: { kind: 'modelRoute', routeId: recoveryRoute.id },
      input: { marker: 'KNOWN-QUOTA-REJECTION' },
      timeZone: 'UTC',
      frequency: 'daily',
      time: '18:00',
    });
    const failureRun = await invoke(page, 'schedules.runNow', {
      id: failureRule.id,
      expectedVersion: failureRule.version,
      requestId: 'failover-proof',
    });
    await poll(
      async () =>
        (await invoke(page, 'attention.list')).some(
          (item) => item.runId === failureRun.id && item.status === 'pending' && item.details.type === 'model_handoff',
        ),
      'A real 429 did not produce a switch approval',
    );
    const scoped = () => requests.filter((item) => JSON.stringify(item.messages).includes('KNOWN-QUOTA-REJECTION'));
    assert.deepEqual(
      scoped().map((item) => item.endpoint),
      ['/v1/chat/completions'],
    );
    await go(page, 'inbox');
    await page.getByRole('button', { name: 'Allow once' }).waitFor();
    await screenshot(page, '18-model-handoff.png');
    await page.getByRole('button', { name: 'Allow once' }).click();
    const recovered = await settled(page, failureRun.id);
    assert.equal(recovered.actualModel.connectionId, backup.id);
    assert.equal(recovered.actualModel.fallbackReason, 'MODEL_RATE_LIMITED');
    assert.deepEqual(
      scoped().map((item) => item.endpoint),
      ['/v1/chat/completions', '/backup/v1/chat/completions'],
    );
    facts.routing = {
      route: route.id,
      actualSources: used,
      companionOverride: true,
      previewSentNoRequests: true,
      failoverAfter429: recovered.id,
    };

    await go(page, 'settings/models/routes');
    await page.getByRole('button', { name: 'New route', exact: true }).click();
    let editor = page.locator('.route-editor-view');
    await editor.waitFor();
    await editor.getByLabel('Name', { exact: true }).fill('Provider fixture route');
    await editor.getByRole('button', { name: 'By provider', exact: true }).click();
    await pickMenuOption(editor.getByLabel('Available candidates'), { label: 'Local test model' });
    await pickMenuOption(editor.getByLabel('Available candidates'), { label: 'Backup provider' });
    await pickMenuOption(editor.getByLabel('Selection strategy'), 'weighted');
    await editor.getByLabel('Weight · Local test model').fill('733');
    await editor.getByLabel('Weight · Local test model').press('Tab');
    await editor.getByRole('button', { name: 'Preview routing', exact: true }).click();
    await editor.getByText('Selected', { exact: true }).waitFor();
    assert.equal(
      (await invoke(page, 'models.list')).routes.some((item) => item.name === 'Provider fixture route'),
      false,
    );
    await editor.getByText('Selected', { exact: true }).scrollIntoViewIfNeeded();
    await screenshot(page, '17-provider-route-draft.png');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    const providerRoute = (await invoke(page, 'models.list')).routes.find(
      (item) => item.name === 'Provider fixture route',
    );
    assert.equal(providerRoute.kind, 'providerRoute');
    assert.equal(providerRoute.candidates[0].weight, 733);
    await page.getByRole('button', { name: /Provider fixture route/ }).click();
    editor = page.locator('.route-editor-view');
    await editor.waitFor();
    await editor.getByLabel('Name', { exact: true }).fill('Updated provider route');
    await editor.getByRole('button', { name: 'Move down', exact: true }).first().click();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    const updated = (await invoke(page, 'models.list')).routes.find((item) => item.id === providerRoute.id);
    assert.equal(updated.name, 'Updated provider route');
    assert.equal(updated.candidates[0].connectionId, backup.id);
    await page.getByRole('button', { name: /Updated provider route/ }).click();
    await editor.waitFor();
    await editor.getByRole('button', { name: 'Remove route', exact: true }).click();
    await editor.getByRole('button', { name: 'Confirm', exact: true }).click();
    await editor.waitFor({ state: 'hidden' });
    assert.equal((await invoke(page, 'models.list')).routes.find((item) => item.id === providerRoute.id).removed, true);
    facts.routing.providerRouteEdit =
      'Created, previewed without writing, reordered, renamed, and removed via the inline UI';

    const official = await invoke(page, 'models.saveConnection', {
      name: 'Official source fixture A',
      kind: 'pi',
      baseUrl: 'https://api.openai.com/v1',
      configuredModels: true,
      models: [{ modelId: 'fixture-model' }],
    });
    await invoke(page, 'models.saveConnection', {
      name: 'Official source fixture B',
      kind: 'pi',
      baseUrl: 'https://api.openai.com/v1',
      configuredModels: true,
      models: [{ modelId: 'fixture-model' }],
    });
    await page.getByRole('button', { name: 'Preview routing', exact: true }).click();
    const directPreview = page.getByRole('dialog');
    await directPreview.getByRole('button', { name: /^OpenAI/ }).waitFor();
    assert.equal(
      await directPreview.getByRole('button', { name: 'Official source fixture A', exact: true }).count(),
      0,
    );
    await directPreview.getByRole('button', { name: 'Specify source', exact: true }).click();
    await directPreview.getByRole('button', { name: 'Official source fixture A', exact: true }).click();
    await screenshot(page, '19-direct-source.png');
    await directPreview.getByRole('button', { name: 'fixture-model', exact: true }).click();
    await directPreview.getByRole('button', { name: 'Preview routing', exact: true }).click();
    await directPreview.getByText('Official source fixture A · fixture-model', { exact: true }).waitFor();
    assert.equal(
      (
        await invoke(page, 'models.preview', {
          selection: { kind: 'direct', connectionId: official.id, modelId: 'fixture-model' },
        })
      ).candidates.length,
      1,
    );
    await directPreview.getByRole('button', { name: 'Close', exact: true }).click();
    facts.routing.specifiedSource =
      'Selected an individual member of an automatic OpenAI group without hiding the group';

    const subagent = page.locator('.setting-row').filter({ hasText: 'Subagent' });
    await subagent.getByRole('button', { name: 'Follow the original model', exact: true }).click();
    const subagentEditor = page.getByRole('dialog');
    await subagentEditor.getByRole('button', { name: 'Local test model', exact: true }).click();
    await subagentEditor.getByRole('button', { name: 'fixture-model', exact: true }).click();
    await subagentEditor.getByRole('button', { name: 'Save', exact: true }).click();
    await subagentEditor.waitFor({ state: 'hidden' });
    assert.equal((await invoke(page, 'models.list')).roleDefaults.subagent.connectionId, primaryModel.id);
    facts.routing.subagentDefaultSaved = true;
  }
  await go(page, 'settings/general');
  await assertToggleClickableAndGeometry(page);
  const settingsTopStripPoints = await page.locator('.workspace-content').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return [
      [rect.left + 120, rect.top + 22],
      [rect.left + rect.width * 0.5, rect.top + 22],
      [rect.right - 80, rect.top + 22],
      [rect.left + rect.width * 0.5, rect.top + 38],
    ];
  });
  for (const [x, y] of settingsTopStripPoints) {
    assert.equal(
      await effectiveAppRegionAt(page, x, y),
      'drag',
      `Settings top strip at (${x}, ${y}) must be draggable`,
    );
  }
  await screenshot(page, '23-settings-light-expanded.png');
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.app-shell')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(
    ([targetLeft, targetTop]) => {
      const rect = document.querySelector('.workspace-sidebar-toggle')?.getBoundingClientRect();
      return !!rect && Math.abs(rect.left - targetLeft) <= 1.5 && Math.abs(rect.top - targetTop) <= 1.5;
    },
    [brandRect.left, brandRect.top],
  );
  await assertToggleClickableAndGeometry(page, brandRect);
  await screenshot(page, '24-settings-light-collapsed.png');
  await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('.app-shell')?.classList.contains('sidebar-collapsed'));
  await page.waitForFunction(
    ([targetLeft, targetTop]) => {
      const rect = document.querySelector('.workspace-sidebar-toggle')?.getBoundingClientRect();
      return !!rect && Math.abs(rect.left - targetLeft) <= 2 && Math.abs(rect.top - targetTop) <= 1.5;
    },
    [expandedBotToggleRect.left, expandedBotToggleRect.top],
  );
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '简体中文', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手');
  await screenshot(page, '07-settings-narrow-zh.png', [420, 800]);
  if (facts.routing) {
    await go(page, 'settings/routes');
    await page.getByRole('heading', { name: '智能路由', exact: true }).waitFor();
    await screenshot(page, '12-routing-narrow-zh-dark.png');
    const overflow = await page
      .locator('.settings-content')
      .evaluate((element) => element.scrollWidth > element.clientWidth + 1);
    assert.equal(overflow, false);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await desktop.evaluate(({ powerMonitor }) => powerMonitor.emit('suspend'));
  assert.equal((await invoke(page, 'settings.get')).scheduleRunning, false);
  await desktop.evaluate(({ powerMonitor }) => powerMonitor.emit('resume'));
  assert.equal((await invoke(page, 'settings.get')).scheduleRunning, true);
  const closed = page.waitForEvent('close');
  await desktop.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.close();
  });
  await closed;
  const opened = desktop.waitForEvent('window');
  await desktop.evaluate(({ app }) => app.emit('activate'));
  page = await opened;
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  assert.equal((await invoke(page, 'settings.get')).scheduleRunning, true);
  facts.lifecycle = 'Window closed and reopened, suspension and resume events exercised';
  await desktop.close();
  desktop = undefined;
  page = await open();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark' && document.title === '搭把手');
  const reloaded = await invoke(page, 'schedules.list');
  assert(reloaded.rules.some((rule) => rule.id === schedule.id));
  await go(page, 'settings/general');
  await screenshot(page, '08-settings-reopened.png');
  assert.deepEqual(errors, []);
  facts.providerRequests = requests.length;
  facts.result = 'passed';
  console.log(JSON.stringify({ ...facts, evidence }, null, 2));
} catch (error) {
  facts.result = 'failed';
  facts.error = error instanceof Error ? error.message : String(error);
  if (desktop) {
    try {
      await screenshot(await desktop.firstWindow(), 'failure.png');
    } catch {}
  }
  console.error(JSON.stringify({ ...facts, evidence, errors }, null, 2));
  process.exitCode = 1;
} finally {
  if (desktop) await desktop.close().catch(() => {});
  provider.close();
  provider.closeAllConnections();
  await writeFile(join(evidence, 'summary.json'), JSON.stringify({ ...facts, errors }, null, 2));
}
