import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-task-p2-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-task-p2-profile-'));
const workspaceDir = await mkdtemp(join(tmpdir(), 'tidehand-task-p2-ws-'));
await mkdir(evidence, { recursive: true });

// Initialize a real Git repo in workspaceDir for authentic Diff/Undo verification
execFileSync('git', ['init'], { cwd: workspaceDir, stdio: 'ignore' });
execFileSync('git', ['config', 'user.email', 'smoke@tidehand.local'], { cwd: workspaceDir, stdio: 'ignore' });
execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: workspaceDir, stdio: 'ignore' });
await writeFile(join(workspaceDir, 'CHANGELOG.md'), '# Changelog\n\n## v0.2.0\n- Initial release\n', 'utf8');
execFileSync('git', ['add', '.'], { cwd: workspaceDir, stdio: 'ignore' });
execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir, stdio: 'ignore' });

// Apply actual disk mutations matching the seeded change set so real Undo/Reapply works on disk!
await writeFile(
  join(workspaceDir, 'CHANGELOG.md'),
  '# Changelog\n\n## v0.2.1\n- Added P2 Task Diff/Undo, Trace Waterfall, and 0-token Guard\n\n## v0.2.0\n- Initial release\n',
  'utf8',
);
await mkdir(join(workspaceDir, 'reports'), { recursive: true });
await writeFile(join(workspaceDir, 'reports', 'audit-2026-11-27.md'), '# Audit\nAll 4 services green.\n', 'utf8');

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

  // Seed Task with P2 workspace write + preRunGuard enabled
  const task = await invoke('flows.save', {
    name: 'Repo Release Maintainer',
    goal: 'Update changelog, audit telemetry tables, and skip with 0 tokens when repo is unchanged.',
    steps: [
      { id: 's1', instruction: 'Inspect repository state and metrics', required: true, kind: 'instruction' },
      { id: 's2', instruction: 'Write release changelog and audit report', required: true, kind: 'instruction' },
    ],
    inputFields: [],
    output: 'Audit report and workspace updates',
    outputMode: 'table',
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
    allowWorkspaceWrite: true,
    preRunGuard: { mode: 'workspace_changed', applyOnManual: true },
  });

  // Seed 3 runs + real turn_change_sets summary + detail file
  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };

  const now = Date.now();
  const diffRunId = 'run-p2-diff-waterfall';
  const bigTableRunId = 'run-p2-big-table';
  const guardSkipRunId = 'run-p2-guard-skip';
  const changeSetId = 'cs-p2-task-1';
  const syntheticSessionId = `flow-run:${diffRunId}`;

  // 1. Run with TraceWaterfall timing/steps/usage + real reversible TurnChangesCard
  putRecord('runs', diffRunId, {
    id: diffRunId,
    status: 'succeeded',
    lastSeq: 6,
    createdAt: now - 25_000,
    startedAt: now - 24_600,
    endedAt: now - 11_400,
    request: {
      requestId: 'flow:p2-diff',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: {},
    },
    actualModel: { modelId: 'gpt-5.2', connectionName: 'OpenAI', harness: 'codex' },
    reasoning: 'Analyzed recent commits, updated CHANGELOG.md, and generated reports/audit-2026-11-27.md.',
    timing: {
      queuedMs: 400,
      ttftMs: 1_800,
      durationMs: 13_200,
      generationMs: 11_400,
      tokensPerSec: 64.5,
    },
    usage: {
      inputTokens: 1840,
      cacheReadTokens: 920,
      outputTokens: 640,
      reasoningTokens: 210,
      totalTokens: 2690,
      reportedCostUsd: 0.0084,
    },
    steps: [
      {
        id: 'st-1',
        kind: 'tool',
        name: 'read_file',
        label: 'Read CHANGELOG.md',
        status: 'confirmed',
        startedAt: now - 22_800,
        endedAt: now - 21_400,
        summary: 'CHANGELOG.md (48 B)',
      },
      {
        id: 'st-2',
        kind: 'tool',
        name: 'edit_file',
        label: 'Edit CHANGELOG.md',
        status: 'confirmed',
        startedAt: now - 20_500,
        endedAt: now - 17_200,
        summary: 'Added v0.2.1 entry',
      },
      {
        id: 'st-3',
        kind: 'tool',
        name: 'write_file',
        label: 'Write audit-2026-11-27.md',
        status: 'confirmed',
        startedAt: now - 16_800,
        endedAt: now - 14_200,
        summary: 'reports/audit-2026-11-27.md',
      },
    ],
    text: '## Release Maintenance Complete\n\nUpdated `CHANGELOG.md` for **v0.2.1** and archived `reports/audit-2026-11-27.md`.',
    result: {
      definitionVersion: 1,
      changeSetId,
    },
  });

  const changelogBefore = '# Changelog\n\n## v0.2.0\n- Initial release\n';
  const changelogAfter =
    '# Changelog\n\n## v0.2.1\n- Added P2 Task Diff/Undo, Trace Waterfall, and 0-token Guard\n\n## v0.2.0\n- Initial release\n';
  const auditAfter = '# Audit\nAll 4 services green.\n';
  const changelogPatch = [
    '===================================================================',
    '--- a/CHANGELOG.md',
    '+++ b/CHANGELOG.md',
    '@@ -1,4 +1,7 @@',
    ' # Changelog',
    ' ',
    '+## v0.2.1',
    '+- Added P2 Task Diff/Undo, Trace Waterfall, and 0-token Guard',
    '+',
    ' ## v0.2.0',
    ' - Initial release',
  ].join('\n');
  const auditPatch = [
    '===================================================================',
    '--- /dev/null',
    '+++ b/reports/audit-2026-11-27.md',
    '@@ -0,0 +1,2 @@',
    '+# Audit',
    '+All 4 services green.',
  ].join('\n');

  putRecord('turn_change_sets', changeSetId, {
    id: changeSetId,
    botId: `flow:${task.id}`,
    sessionId: syntheticSessionId,
    runId: diffRunId,
    anchorMessageId: diffRunId,
    cwd: workspaceDir,
    source: 'controlled-cow',
    state: 'complete',
    workspaceState: 'applied',
    isReversible: true,
    incompleteReasons: [],
    files: [
      { path: 'CHANGELOG.md', status: 'modified', additions: 3, deletions: 0 },
      { path: 'reports/audit-2026-11-27.md', status: 'added', additions: 2, deletions: 0 },
    ],
    fileCount: 2,
    additions: 5,
    deletions: 0,
    createdAt: now - 24_000,
    completedAt: now - 11_400,
  });

  // Write turn-changes detail file where turn-changes.ts reads it
  const safeSession = syntheticSessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  const detailDir = join(profile, 'workspace', 'turn-changes', safeSession);
  await mkdir(detailDir, { recursive: true });
  const crypto = await import('node:crypto');
  const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  await writeFile(
    join(detailDir, `${changeSetId}.json`),
    JSON.stringify({
      version: 1,
      reversibleFormat: 'exact-text-v1',
      id: changeSetId,
      botId: `flow:${task.id}`,
      sessionId: syntheticSessionId,
      runId: diffRunId,
      anchorMessageId: diffRunId,
      cwd: workspaceDir,
      unifiedDiff: `${changelogPatch}\n${auditPatch}`,
      files: [
        {
          path: 'CHANGELOG.md',
          status: 'modified',
          beforeExists: true,
          beforeText: changelogBefore,
          beforeSha256: sha(changelogBefore),
          afterExists: true,
          afterText: changelogAfter,
          afterSha256: sha(changelogAfter),
          additions: 3,
          deletions: 0,
          unifiedDiff: changelogPatch,
        },
        {
          path: 'reports/audit-2026-11-27.md',
          status: 'added',
          beforeExists: false,
          beforeText: '',
          afterExists: true,
          afterText: auditAfter,
          afterSha256: sha(auditAfter),
          additions: 2,
          deletions: 0,
          unifiedDiff: auditPatch,
        },
      ],
    }),
    'utf8',
  );

  // 2. Large-dataset 1,200-row virtualized table run
  const bigRows = Array.from({ length: 1200 }, (_, i) => ({
    id: `SVC-${String(i + 1).padStart(4, '0')}`,
    endpoint: `/api/v1/resource/${i + 1}`,
    p95Ms: 18 + ((i * 37) % 180),
    status: i % 19 === 0 ? 'warning' : 'healthy',
    region: ['us-east', 'eu-west', 'ap-sg'][i % 3],
  }));
  putRecord('runs', bigTableRunId, {
    id: bigTableRunId,
    status: 'succeeded',
    lastSeq: 3,
    createdAt: now - 90_000,
    startedAt: now - 89_000,
    endedAt: now - 81_000,
    request: {
      requestId: 'flow:p2-big',
      trigger: 'schedule',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: {},
    },
    actualModel: { modelId: 'gpt-5.2', connectionName: 'OpenAI', harness: 'codex' },
    text: '[]',
    result: {
      definitionVersion: 1,
      structured: bigRows,
    },
  });

  // 3. Zero-token pre-run guard skipped run
  putRecord('runs', guardSkipRunId, {
    id: guardSkipRunId,
    status: 'succeeded',
    lastSeq: 2,
    createdAt: now - 160_000,
    startedAt: now - 160_000,
    endedAt: now - 160_000,
    request: {
      requestId: 'flow:p2-skip',
      trigger: 'schedule',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: {},
    },
    text: '',
    timing: { queuedMs: 0, durationMs: 0 },
    result: {
      definitionVersion: 1,
      noUpdate: true,
      preRunSkipped: true,
      preRunGuardMode: 'workspace_changed',
      noUpdateReason: 'Workspace unchanged since last successful run (0 tokens)',
    },
  });
  db.close();

  // 1. ZH Light — TraceWaterfall expanded + TurnChangesCard visible
  await setPrefs('zh-CN', 'light');
  await go(`flows/${task.id}/runs/${diffRunId}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.trace-waterfall-toggle').waitFor();
  await page.locator('.trace-waterfall-toggle').click();
  await page.locator('.trace-waterfall-panel').waitFor();
  await page.locator('.turn-changes-card').waitFor();
  const changesText = await page.locator('.turn-changes-card').textContent();
  assert.ok(changesText?.includes('本次改动 2 个文件'), `Expected 2 changed files, got: ${changesText}`);
  await shot('01-p2-changes-and-waterfall-zh-light.png', [1360, 880]);

  // 2. Inspect unified Diff modal + verify real Undo -> Reapply cycle
  await page.locator('.turn-changes-card button', { hasText: '查看 Diff' }).click();
  await page.locator('dialog[open] .turn-diff-hunks').waitFor();
  await shot('02-p2-diff-modal-zh-light.png');
  await page.keyboard.press('Escape');

  await page.locator('.turn-changes-card button', { hasText: '撤销改动' }).click();
  await page.locator('.turn-changes-badge', { hasText: '已撤销' }).waitFor();
  await page.locator('.turn-changes-card button', { hasText: '重新应用' }).click();
  await page.locator('.turn-changes-card button', { hasText: '撤销改动' }).waitFor();

  // 3. Large 1,200-row virtualized table verification
  await page.locator(`a[href="#/flows/${task.id}/runs/${bigTableRunId}"]`).click();
  const scrollBox = page.locator('.structured-table-scroll[data-virtualized="true"]');
  await scrollBox.waitFor();
  assert.equal(await scrollBox.getAttribute('data-total-rows'), '1200');
  const renderedRows = await page.locator('.structured-table tbody tr.structured-virtual-row').count();
  assert.ok(renderedRows > 10 && renderedRows < 50, `Expected windowed virtual rows (10..50), got ${renderedRows}`);
  // Scroll mid-table and confirm range updates
  await scrollBox.evaluate((el) => {
    el.scrollTop = 19_000;
  });
  await page.waitForTimeout(200);
  const rangeText = await page.locator('.structured-row-range').textContent();
  assert.ok(rangeText && !rangeText.startsWith('1–'), `Expected scrolled virtual range, got: ${rangeText}`);
  await shot('03-p2-virtual-table-1200-rows-zh-light.png');

  // 4. Zero-token pre-run skip run + Inspector Configure tab P2 controls
  await page.locator(`a[href="#/flows/${task.id}/runs/${guardSkipRunId}"]`).click();
  await page.locator('.flow-quiet-banner').waitFor();
  const skipText = await page.locator('.flow-quiet-banner').textContent();
  assert.ok(skipText?.includes('零 Token 跳过'), `Expected 0-token skip banner, got: ${skipText}`);
  await page.locator('.workspace-inspector button', { hasText: '配置与定时' }).click();
  await page.waitForTimeout(200);
  const inspectorText = await page.locator('.workspace-inspector').textContent();
  assert.ok(inspectorText?.includes('允许写入工作区'), 'Inspector should show Allow workspace writes');
  assert.ok(inspectorText?.includes('零 Token 前置守卫'), 'Inspector should show Pre-run guard');
  await page.locator('.workspace-inspector h3', { hasText: '零 Token 前置守卫' }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await shot('04-p2-prerun-skip-and-inspector-zh-light.png');

  // 5. EN Dark Wide — TraceWaterfall + TurnChangesCard + Inspector dark parity
  await setPrefs('en', 'dark');
  await go(`flows/${task.id}/runs/${diffRunId}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.trace-waterfall-toggle').click();
  await page.locator('.trace-waterfall-panel').waitFor();
  await page.locator('.turn-changes-card').waitFor();
  await page.locator('.workspace-inspector button', { hasText: 'Configure' }).click();
  await page.waitForTimeout(200);
  await shot('05-p2-dark-waterfall-changes-en.png', [1360, 880]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('TASK_P2_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
