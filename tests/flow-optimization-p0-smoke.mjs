import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-task-p0-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-task-p0-profile-'));
const workspaceDir = await mkdtemp(join(tmpdir(), 'tidehand-task-p0-ws-'));
await mkdir(evidence, { recursive: true });
await writeFile(join(workspaceDir, 'release-notes.md'), '# v0.2.0\n- Shared execution layer for BOT & Task\n');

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

  // Seed active BOT for handoff verification
  const bot = await invoke('bots.save', {
    name: 'Harbor',
    summary: 'Release triage companion',
    role: 'Help investigate Task anomalies and follow up on release audits.',
    avatarColor: 'coral',
  });

  // Seed Task v1 -> v2 with workspace & workspace_auto policy
  const taskV1 = await invoke('flows.save', {
    name: 'Release Readiness Audit',
    goal: 'Check latency, test gates, and workspace notes before release.',
    steps: [
      { id: 's1', instruction: 'Inspect release notes in workspace', required: true, kind: 'instruction' },
      { id: 's2', instruction: 'Verify telemetry SLO thresholds', required: true, kind: 'instruction' },
    ],
    inputFields: [
      { name: 'env', type: 'text', required: true, defaultValue: 'production' },
      { name: 'windowHours', type: 'number', required: false, defaultValue: 24 },
    ],
    output: 'Structured Markdown readiness report with risk table',
    completion: 'Report includes latency metrics and go/no-go verdict',
    workspacePath: workspaceDir,
    permissionPolicy: 'ask',
  });

  const task = await invoke('flows.save', {
    id: taskV1.id,
    expectedVersion: taskV1.version,
    name: taskV1.name,
    goal: taskV1.goal,
    steps: [
      ...taskV1.steps,
      { id: 's3', instruction: 'Highlight optional follow-up risks', required: false, kind: 'instruction' },
    ],
    inputFields: taskV1.inputFields,
    output: taskV1.output,
    completion: taskV1.completion,
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
  });

  const mcpAppHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: var(--font-sans, -apple-system, sans-serif);
    background: var(--color-background-primary, #fff);
    color: var(--color-text-primary, #181818);
    padding: 14px 16px;
  }
  .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
  .pill { font-size: 11.5px; padding: 2px 8px; border-radius: 99px; background: rgba(228,90,66,0.14); color: var(--color-accent, #e45a42); font-weight: 500; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .card { padding: 10px 12px; border-radius: 10px; background: var(--color-background-secondary, #f5f4f1); border: 1px solid var(--color-border, rgba(24,24,24,0.08)); }
  .k { font-size: 11px; color: var(--color-text-secondary, #6a6a6a); }
  .v { font-size: 18px; font-weight: 600; margin-top: 2px; }
</style>
</head>
<body>
  <div class="head"><strong style="font-size:13.5px;">SLO Verification Panel</strong><span id="status" class="pill">Init…</span></div>
  <div class="grid">
    <div class="card"><div class="k">P95 Latency</div><div class="v" id="lat">--</div></div>
    <div class="card"><div class="k">Error Rate</div><div class="v" id="err">--</div></div>
    <div class="card"><div class="k">Gate Status</div><div class="v" id="gate">--</div></div>
  </div>
<script>
  function applyCtx(ctx) {
    if (!ctx || !ctx.styles || !ctx.styles.variables) return;
    for (const [k, v] of Object.entries(ctx.styles.variables)) {
      document.documentElement.style.setProperty(k, v);
    }
  }
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.id === 1 && m.result) {
      applyCtx(m.result.hostContext);
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: document.body.scrollHeight + 10 } }, '*');
    } else if (m.method === 'ui/notifications/host-context-changed') {
      applyCtx(m.params);
    } else if (m.method === 'ui/notifications/tool-result') {
      const sc = m.params?.structuredContent || {};
      document.getElementById('lat').textContent = sc.latency || '42ms';
      document.getElementById('err').textContent = sc.errorRate || '0.02%';
      document.getElementById('gate').textContent = sc.gate || 'PASS';
      document.getElementById('status').textContent = 'MCP 2026-01-26 Ready';
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: document.body.scrollHeight + 10 } }, '*');
    }
  });
  window.parent.postMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'ui/initialize',
    params: { protocolVersion: '2026-01-26', clientInfo: { name: 'slo-panel', version: '1.0.0' } }
  }, '*');
</script>
</body>
</html>`;

  // Seed deterministic Task runs + pending F10 approval in SQLite for visual inspection
  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };

  const now = Date.now();
  const richRunId = 'run-task-p0-rich';
  const approvalRunId = 'run-task-p0-approval';
  const failedRunId = 'run-task-p0-failed';

  putRecord('runs', richRunId, {
    id: richRunId,
    status: 'succeeded',
    lastSeq: 6,
    createdAt: now - 25_000,
    startedAt: now - 24_000,
    endedAt: now - 6_000,
    request: {
      requestId: 'flow:seed-rich',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: { env: 'production', windowHours: 24 },
    },
    actualModel: { modelId: 'gpt-5.2', connectionName: 'OpenAI', harness: 'codex' },
    reasoning: 'Checked release-notes.md in workspace, verified p95 latency and error rate against release thresholds.',
    steps: [
      {
        id: 'st-1',
        kind: 'tool',
        name: 'read_file',
        label: 'Read release-notes.md',
        status: 'confirmed',
        startedAt: now - 22_000,
        endedAt: now - 20_000,
        summary: 'release-notes.md (56 B)',
      },
      {
        id: 'st-2',
        kind: 'tool',
        name: 'mcp_obs_query_slo',
        label: 'Observability · query_slo',
        status: 'confirmed',
        startedAt: now - 18_000,
        endedAt: now - 11_000,
        summary: '{"env":"production","windowHours":24}',
      },
    ],
    text: [
      '## Release Readiness Verdict: Go',
      '',
      'All mandatory gates passed over the last **24 hours** in `production`.',
      '',
      '| Gate | Observed | Threshold | Status |',
      '| --- | --- | --- | --- |',
      '| P95 Latency | 42ms | < 100ms | Pass |',
      '| Error Rate | 0.02% | < 0.10% | Pass |',
      '| Unit Tests | 89 / 89 | 100% | Pass |',
      '',
      '```ts',
      'export const releaseVerdict = { env: "production", ready: true, p95Ms: 42 };',
      '```',
    ].join('\n'),
    uiBlocks: [
      {
        id: 'mcp-app-task-1',
        kind: 'mcp_app',
        serverId: 'srv-obs',
        serverName: 'Observability',
        toolName: 'mcp_obs_query_slo',
        toolLabel: 'query_slo',
        resourceUri: 'ui://obs/slo-panel',
        mimeType: 'text/html;profile=mcp-app',
        html: mcpAppHtml,
        toolInput: { env: 'production' },
        toolResult: { structuredContent: { latency: '42ms', errorRate: '0.02%', gate: 'PASS' } },
      },
      {
        id: 'a2ui-task-1',
        kind: 'a2ui',
        surfaceId: 'release-ack',
        messages: [
          { createSurface: { surfaceId: 'release-ack', title: 'Audit Sign-off (A2UI)', root: 'root' } },
          {
            updateComponents: {
              surfaceId: 'release-ack',
              components: [
                { id: 'root', component: 'Column', children: ['msg', 'row'] },
                { id: 'msg', component: 'Text', text: 'All SLO checks are green. Record your release sign-off below.' },
                { id: 'row', component: 'Row', children: ['ackBtn'] },
                {
                  id: 'ackBtn',
                  component: 'Button',
                  primary: true,
                  label: 'Acknowledge Report',
                  action: { name: 'ack_report' },
                },
              ],
            },
          },
        ],
      },
    ],
    result: {
      definitionVersion: 2,
      stepResults: {
        s1: { status: 'succeeded', required: true },
        s2: { status: 'succeeded', required: true },
        s3: { status: 'succeeded', required: false },
      },
    },
  });

  putRecord('runs', approvalRunId, {
    id: approvalRunId,
    status: 'waiting_approval',
    lastSeq: 3,
    createdAt: now - 120_000,
    startedAt: now - 118_000,
    request: {
      requestId: 'flow:seed-approval',
      trigger: 'schedule',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: { env: 'staging', windowHours: 6 },
    },
    reasoning: 'Preparing to post readiness digest to external Slack MCP server.',
    text: 'Drafted staging readiness summary. Waiting for approval to publish to external channel…',
    result: { definitionVersion: 2 },
  });

  putRecord('attention_requests', 'att-task-p0-1', {
    id: 'att-task-p0-1',
    version: 1,
    kind: 'approval',
    runId: approvalRunId,
    status: 'pending',
    createdAt: now - 100_000,
    expiresAt: now + 3_600_000,
    details: {
      type: 'local_mcp_tool',
      toolName: 'mcp_slack_post_message',
      toolLabel: 'Slack · post_message',
      destination: 'Slack MCP',
      argumentSummary: '{"channel":"#releases","text":"Staging audit ready"}',
      executor: { kind: 'flow', id: task.id },
    },
  });

  putRecord('runs', failedRunId, {
    id: failedRunId,
    status: 'failed',
    lastSeq: 2,
    createdAt: now - 300_000,
    startedAt: now - 299_000,
    endedAt: now - 295_000,
    request: {
      requestId: 'flow:seed-failed',
      trigger: 'object_call',
      executor: { kind: 'flow', id: task.id },
      target: { flowId: task.id },
      input: { env: 'canary' },
    },
    text: '',
    error: 'TOOL_PERMISSION_REQUIRED',
    result: { definitionVersion: 1 },
  });
  db.close();

  // Persist result.txt artifact on the succeeded run via host IPC
  await invoke('artifacts.saveResult', { runId: richRunId });

  // 1. ZH Light Wide — rich Markdown, Steps, MCP App iframe, A2UI card, Artifact chip, Action bar
  await setPrefs('zh-CN', 'light');
  await go(`flows/${task.id}/runs/${richRunId}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.md-table').waitFor();
  await page.locator('.mcp-app-iframe').waitFor();
  await page.locator('.a2ui-card').waitFor();
  const frame = page.frameLocator('.mcp-app-iframe');
  await frame.locator('#lat').waitFor();
  assert.equal(await frame.locator('#lat').textContent(), '42ms');
  assert.equal(await frame.locator('#status').textContent(), 'MCP 2026-01-26 Ready');

  // Expand MessageSteps to verify declared + tool steps rendering
  await page.locator('.message-steps-toggle').click();
  await page.locator('.step-list-declared').waitFor();
  await shot('01-task-p0-viewport-zh-light.png', [1360, 880]);

  // Scroll down inside workspace to verify MCP App iframe, A2UI card, artifact chip & action bar visually
  await page.locator('.flow-result-actions').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await shot('01b-task-p0-rich-result-zh-light.png');

  // Verify artifact preview modal opens cleanly
  await page.locator('.flow-artifacts-bar .attachment-chip').first().click();
  await page.locator('.attachment-text-preview').waitFor();
  await page.keyboard.press('Escape');

  // 2. Right Inspector "配置与定时" tab — Model, Workspace/Folders, Three-tier Permission Policy, Capabilities, Schedules
  await page.locator('.workspace-inspector button', { hasText: '配置与定时' }).click();
  await page.waitForTimeout(200);
  const inspectorText = await page.locator('.workspace-inspector').textContent();
  assert.ok(inspectorText?.includes('工作区与目录'), 'TaskInspector should show Workspace & folders');
  assert.ok(inspectorText?.includes('权限策略'), 'TaskInspector should show Permission policy');
  assert.ok(inspectorText?.includes('应用与技能'), 'TaskInspector should show Apps & skills');
  await shot('02-task-p0-inspector-settings-zh-light.png');

  // 3. Switch to waiting_approval run — verify Inline F10 Approval Card inside Task viewport
  await page.locator(`a[href="#/flows/${task.id}/runs/${approvalRunId}"]`).click();
  await page.locator('.inline-attention-card').waitFor();
  await page.locator('.inline-attention-card').scrollIntoViewIfNeeded();
  const approvalText = await page.locator('.inline-attention-card').textContent();
  assert.ok(
    approvalText?.includes('Slack · post_message'),
    'Inline F10 approval card should display pending Task tool',
  );
  await shot('03-task-p0-inline-approval-zh-light.png');

  // 4. Switch back to rich run -> open "转给 BOT 继续聊" modal -> verify clean handoff dialog
  await page.locator(`a[href="#/flows/${task.id}/runs/${richRunId}"]`).click();
  await page.locator('.flow-result-actions button', { hasText: '转给 BOT 继续聊' }).scrollIntoViewIfNeeded();
  await page.locator('.flow-result-actions button', { hasText: '转给 BOT 继续聊' }).click();
  await page.locator('dialog[open] select').waitFor();
  await shot('04-task-p0-handoff-modal-zh-light.png');
  await page.keyboard.press('Escape');

  // 5. EN Dark Wide — verify dark theme tokens & live MCP App / A2UI dark sync
  await setPrefs('en', 'dark');
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.mcp-app-iframe').waitFor();
  await page.locator('.a2ui-card').waitFor();
  const darkFrame = page.frameLocator('.mcp-app-iframe');
  await darkFrame.locator('#lat').waitFor();
  assert.equal(await darkFrame.locator('#lat').textContent(), '42ms');
  await page.locator('.flow-result-actions').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await shot('05-task-p0-dark-wide.png', [1360, 880]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('TASK_P0_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
