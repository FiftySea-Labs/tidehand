import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-task-p1-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-task-p1-profile-'));
const workspaceDir = await mkdtemp(join(tmpdir(), 'tidehand-task-p1-ws-'));
await mkdir(evidence, { recursive: true });
await writeFile(join(workspaceDir, 'slo-snapshot.json'), JSON.stringify({ ok: true }));

let desktop;
const errors = [];

try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: executable,
    env,
    args: ['--use-mock-keychain', `--tidehand-test-data=${profile}`],
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(15_000);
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
  const setPrefs = async (language, theme) => {
    const current = await invoke('appearance.get');
    await invoke('appearance.update', {
      expectedVersion: current.version,
      patch: { mode: theme },
    });
    await page.evaluate(
      ([lang, th]) => {
        localStorage.setItem('tidehand.preferences', JSON.stringify({ language: lang, theme: th }));
        document.documentElement.lang = lang;
        window.tidehand.setPresentation(lang, th);
      },
      [language, theme],
    );
  };
  const shot = async (name, size) => {
    if (size) {
      const win = await desktop.browserWindow(page);
      await win.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await page.waitForFunction(([w]) => Math.abs(innerWidth - w) <= 4, size);
    }
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // Seed Task with P1 input types, presets, table output mode, quiet skip & on_error_only notify policy
  const task = await invoke('flows.save', {
    name: 'Service SLO Patrol',
    goal: 'Collect structured SLO metrics across core services and stay quiet when healthy.',
    steps: [
      {
        id: 's1',
        instruction: 'Inspect target directory snapshots and telemetry',
        required: true,
        kind: 'instruction',
      },
      {
        id: 's2',
        instruction: 'Return structured service table or report no update',
        required: true,
        kind: 'instruction',
      },
    ],
    inputFields: [
      {
        name: 'env',
        type: 'select',
        required: true,
        options: ['production', 'staging', 'canary'],
        defaultValue: 'production',
      },
      { name: 'scopes', type: 'select', required: false, options: ['latency', 'errors', 'saturation'], multiple: true },
      { name: 'windowHours', type: 'number', required: false, defaultValue: 24 },
      { name: 'strictMode', type: 'boolean', required: false, defaultValue: true },
      { name: 'targetDir', type: 'directory', required: false },
      { name: 'screenshot', type: 'image', required: false },
    ],
    inputPresets: [
      {
        name: 'Prod 24h Full',
        values: { env: 'production', scopes: ['latency', 'errors', 'saturation'], windowHours: 24, strictMode: true },
      },
      { name: 'Staging Quick', values: { env: 'staging', scopes: ['latency'], windowHours: 4, strictMode: false } },
    ],
    output: 'JSON array of per-service SLO rows',
    outputMode: 'table',
    notifyPolicy: 'on_error_only',
    silentWhenNoUpdate: true,
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
  });

  // Seed a Weekday cron schedule owned by this Task
  const schedule = await invoke('schedules.save', {
    name: 'Weekday Morning Patrol',
    owner: { kind: 'flow', id: task.id },
    mode: 'flow',
    targetId: task.id,
    frequency: 'cron',
    cronExpr: '0 9 * * 1-5',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    input: { env: 'production', windowHours: 24, strictMode: true },
  });

  // Seed runs & schedule occurrence in SQLite
  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };

  const now = Date.now();
  const tableRunId = 'run-task-p1-table';
  const quietRunId = 'run-task-p1-quiet';
  const structuredRows = [
    { service: 'api-gateway', p95Ms: 38, errorRate: '0.01%', status: 'healthy', owner: 'core' },
    { service: 'billing-worker', p95Ms: 112, errorRate: '0.18%', status: 'warning', owner: 'payments' },
    { service: 'relay-edge', p95Ms: 24, errorRate: '0.00%', status: 'healthy', owner: 'infra' },
    { service: 'search-index', p95Ms: 65, errorRate: '0.03%', status: 'healthy', owner: 'data' },
  ];

  putRecord('runs', tableRunId, {
    id: tableRunId,
    status: 'succeeded',
    lastSeq: 4,
    createdAt: now - 30_000,
    startedAt: now - 29_000,
    endedAt: now - 12_000,
    request: {
      requestId: 'flow:p1-table',
      trigger: 'schedule',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: { env: 'production', scopes: ['latency', 'errors'], windowHours: 24, strictMode: true },
      origin: { scheduleId: schedule.id },
    },
    actualModel: { modelId: 'gpt-5.2', connectionName: 'OpenAI', harness: 'codex' },
    reasoning: 'Aggregated p95 latency and error rates across four services.',
    text: '```json\n' + JSON.stringify(structuredRows, null, 2) + '\n```',
    result: {
      definitionVersion: 1,
      structured: structuredRows,
    },
  });

  putRecord('runs', quietRunId, {
    id: quietRunId,
    status: 'succeeded',
    lastSeq: 3,
    createdAt: now - 120_000,
    startedAt: now - 119_000,
    endedAt: now - 113_000,
    request: {
      requestId: 'flow:p1-quiet',
      trigger: 'schedule',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: { env: 'production', windowHours: 24, strictMode: true },
      origin: { scheduleId: schedule.id },
    },
    actualModel: { modelId: 'gpt-5.2', connectionName: 'OpenAI', harness: 'codex' },
    text: 'All four services stayed within SLO thresholds; no new alerts.',
    result: {
      definitionVersion: 1,
      noUpdate: true,
      noUpdateReason: 'All SLO metrics remained green with zero anomalies',
    },
  });

  putRecord('schedule_occurrences', `${schedule.id}:occ-1`, {
    id: `${schedule.id}:occ-1`,
    scheduleId: schedule.id,
    scheduleVersion: 1,
    scheduledForUtc: now - 30_000,
    nominalLocal: '2026-11-27T09:00',
    status: 'claimed',
    runId: tableRunId,
  });
  putRecord('schedule_occurrences', `${schedule.id}:occ-0`, {
    id: `${schedule.id}:occ-0`,
    scheduleId: schedule.id,
    scheduleVersion: 1,
    scheduledForUtc: now - 86_400_000,
    nominalLocal: '2026-11-26T09:00',
    status: 'claimed',
    runId: quietRunId,
  });
  db.close();

  // 1. ZH Light — Structured Table view, search filter, column sort & JSON tree toggle
  await setPrefs('zh-CN', 'light');
  await go(`flows/${task.id}/runs/${tableRunId}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.structured-table').waitFor();
  assert.equal(await page.locator('.structured-table tbody tr').count(), 4);

  // Test live search filter
  await page.locator('.structured-search').fill('billing');
  assert.equal(await page.locator('.structured-table tbody tr').count(), 1);
  await page.locator('.structured-search').fill('');
  assert.equal(await page.locator('.structured-table tbody tr').count(), 4);

  // Test column sorting by p95Ms
  await page.locator('.structured-sort-btn', { hasText: 'p95Ms' }).click();
  const firstRowText = await page.locator('.structured-table tbody tr').first().textContent();
  assert.ok(firstRowText?.includes('relay-edge'), `Expected smallest p95Ms row first, got: ${firstRowText}`);

  // Test switching to JSON tree and back to Table
  await page.locator('.structured-result-bar button', { hasText: 'JSON' }).first().click();
  await page.locator('.json-tree').waitFor();
  await page.locator('.structured-result-bar button', { hasText: '表格' }).click();
  await page.locator('.structured-table').waitFor();
  await shot('01-p1-structured-table-zh-light.png', [1360, 880]);

  // 2. Switch to quiet run — verify quiet badge in run list + quiet banner in viewport
  await page.locator(`a[href="#/flows/${task.id}/runs/${quietRunId}"]`).click();
  await page.locator('.flow-quiet-banner').waitFor();
  const quietBanner = await page.locator('.flow-quiet-banner').textContent();
  assert.ok(quietBanner?.includes('All SLO metrics remained green'));
  await shot('02-p1-quiet-run-zh-light.png');

  // 3. Open Flow Start modal — verify Input Presets quick-fill chips & extended controls
  await page.locator('.workspace-inspector button', { hasText: '配置与定时' }).click();
  await page.waitForTimeout(150);
  await page.locator('.flow-header-actions button').first().click();
  await page.locator('dialog[open] .flow-preset-chip').first().waitFor();
  await page.locator('dialog[open] .flow-preset-chip', { hasText: 'Staging Quick' }).click();
  const selectedEnv = await page.locator('dialog[open] select').first().inputValue();
  assert.equal(selectedEnv, 'staging');
  await shot('03-p1-start-modal-presets-zh-light.png');
  await page.keyboard.press('Escape');

  // 4. FlowInspector Configure tab — Notifications & quiet mode + in-place EntitySchedules + recent occurrences
  await page.locator('.entity-schedule-main').first().scrollIntoViewIfNeeded();
  const schedText = await page.locator('.entity-schedule-main').first().textContent();
  assert.ok(schedText?.includes('工作日 09:00'), `Expected Chinese schedule summary, got: ${schedText}`);
  await page.locator('.entity-schedule-main').first().click();
  await page.locator('.entity-schedule-history').waitFor();
  await shot('04-p1-inspector-schedules-notify-zh-light.png');

  // 5. Open in-place ScheduleEditor modal from inspector '+' button
  await page.locator('.detail-section:has(.entity-schedule-card) .detail-section-head button').click();
  await page.locator('dialog[open] .schedule-quick-presets').waitFor();
  await page.locator('dialog[open] .schedule-quick-presets button', { hasText: '工作日 09:00' }).click();
  await shot('05-p1-schedule-editor-modal-zh-light.png');
  await page.keyboard.press('Escape');

  // 6. New Flow modal via sidebar '+' -> '新建流程' — Built-in template cards auto-fill
  await page.locator('#workspace-navigation button[aria-label="新建"]').click();
  await page.locator('dialog[open] button.entry', { hasText: '新建流程' }).click();
  await page.locator('dialog[open] .flow-template-card').first().waitFor();
  const templateCount = await page.locator('dialog[open] .flow-template-card').count();
  assert.ok(templateCount >= 4, `Expected >=4 built-in templates, got ${templateCount}`);
  await page.locator('dialog[open] .flow-template-card').first().click();
  await shot('06-p1-templates-new-task-zh-light.png');
  await page.keyboard.press('Escape');

  // 7. EN Dark Wide — Structured table + Inspector Configure tab bilingual dark verification
  await setPrefs('en', 'dark');
  await go(`flows/${task.id}/runs/${tableRunId}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.structured-table').waitFor();
  await page.locator('.workspace-inspector button', { hasText: 'Configure' }).click();
  await page.waitForTimeout(200);
  const enSchedText = await page.locator('.entity-schedule-main').first().textContent();
  assert.ok(enSchedText?.includes('Weekdays at 09:00'), `Expected English schedule summary, got: ${enSchedText}`);
  await shot('07-p1-dark-structured-inspector-en.png', [1360, 880]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('TASK_P1_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
