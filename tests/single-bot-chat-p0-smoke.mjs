import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-single-bot-p0-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-single-bot-profile-'));
const workspaceDir = await mkdtemp(join(tmpdir(), 'tidehand-single-bot-ws-'));
await mkdir(evidence, { recursive: true });
await writeFile(join(workspaceDir, 'AGENTS.md'), '# Project Rules\nAlways summarize key decisions clearly.');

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
  const setPrefs = async (language, theme) =>
    page.evaluate(
      ([lang, th]) => {
        localStorage.setItem('tidehand.preferences', JSON.stringify({ language: lang, theme: th }));
        document.documentElement.lang = lang;
        document.documentElement.dataset.theme = th === 'dark' ? 'dark' : 'light';
        window.tidehand.setPresentation(lang, th);
      },
      [language, theme],
    );

  const shot = async (name, size) => {
    if (size) {
      const win = await desktop.browserWindow(page);
      await win.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await page.waitForFunction(([w]) => Math.abs(innerWidth - w) <= 4, size);
    }
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // Seed a real BOT with extended P0 fields, staged attachments, and a rich transcript directly in SQLite via IPC + DB seed.
  const bot = await invoke('bots.save', {
    name: 'Harbor',
    summary: 'Release planning & technical review companion',
    role: 'Help review plans, summarize metrics, and keep responses crisp.',
    avatarColor: 'coral',
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
  });

  // Stage an image attachment (1x1 coral PNG) and a markdown note attachment.
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVQI12P4z8BQDwAEgAF/QualIQAAAABJRU5ErkJggg==';
  const imgAtt = await invoke('attachments.stageFromData', {
    botId: bot.id,
    name: 'architecture-sketch.png',
    mimeType: 'image/png',
    base64: pngBase64,
  });
  const docAtt = await invoke('attachments.stageFromData', {
    botId: bot.id,
    name: 'q4-metrics.md',
    mimeType: 'text/markdown',
    base64: Buffer.from('# Q4 Metrics\n- Latency: 42ms\n- Pass rate: 99.4%\n').toString('base64'),
  });

  // Seed rich conversation messages via sqlite directly so we can visually inspect Markdown, code highlight,
  // KaTeX math, Mermaid diagram, compaction divider, reasoning/tool steps, and hover actions cleanly.
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(profile, 'workspace', 'workspace.sqlite');
  const session = await invoke('conversations.create', { botId: bot.id, title: 'Q4 Launch Readiness' });
  await invoke('conversations.create', { botId: bot.id, title: 'API Latency Deep-Dive' });

  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };
  const runId = 'smoke-rich-run-1';
  putRecord('runs', runId, {
    id: runId,
    request: {
      requestId: 'smoke-req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'Review Q4 metrics and render architecture diagram' },
    },
    status: 'succeeded',
    lastSeq: 4,
    createdAt: now - 4000,
    startedAt: now - 3800,
    endedAt: now - 500,
    text: 'done',
    reasoning:
      '1. Checked workspace AGENTS.md rules.\n2. Parsed q4-metrics.md latency figures.\n3. Summarized comparison table and release flow diagram.',
    steps: [
      {
        id: 's1',
        kind: 'tool',
        name: 'read_file',
        label: 'Read q4-metrics.md',
        status: 'confirmed',
        startedAt: now - 3500,
        endedAt: now - 3100,
        summary: '{"path":"q4-metrics.md"}',
      },
      {
        id: 's2',
        kind: 'tool',
        name: 'mcp_linear_list',
        label: 'Linear · list_issues',
        status: 'confirmed',
        startedAt: now - 3000,
        endedAt: now - 2200,
        summary: '{"team":"Core"}',
      },
    ],
    usage: { inputTokens: 14200, outputTokens: 640, contextTokens: 14840 },
  });

  const richMarkdown = [
    'Here is the **Q4 Launch Readiness** summary from `q4-metrics.md`:',
    '',
    '| Metric | Target | Current | Status |',
    '| --- | --- | --- | --- |',
    '| P95 Latency | < 60ms | **42ms** | On Track |',
    '| Pass Rate | > 99.0% | **99.4%** | Healthy |',
    '',
    'Throughput speedup follows $S = \\frac{T_{\\text{old}}}{T_{\\text{new}}} \\approx 1.85\\times$:',
    '',
    '```ts',
    'export function computeBudget(windowTokens: number, used: number): number {',
    '  return Math.max(0, Math.round(windowTokens * 0.8) - used);',
    '}',
    '```',
    '',
    '```mermaid',
    'flowchart LR',
    '  Input["User + Files"] --> Context["Context Budget"]',
    '  Context --> Gate["F10 Permission Gate"]',
    '  Gate --> Reply["Rich Markdown Reply"]',
    '```',
  ].join('\n');

  putRecord('messages', 'smoke-msg-1', {
    id: 'smoke-msg-1',
    botId: bot.id,
    sessionId: session.id,
    seq: 1,
    role: 'user',
    text: 'Please review the attached Q4 metrics and draft a readiness table with a quick flow diagram.',
    attachments: [imgAtt, docAtt],
    createdAt: now - 5000,
  });
  putRecord('messages', 'smoke-msg-2', {
    id: 'smoke-msg-2',
    botId: bot.id,
    sessionId: session.id,
    seq: 2,
    role: 'assistant',
    text: richMarkdown,
    runId,
    userMessageId: 'smoke-msg-1',
    createdAt: now - 500,
    completedSeq: 1,
  });
  putRecord('bot_sessions', session.id, { ...session, nextSeq: 3, completedSeq: 1, updatedAt: now });

  // Also seed a pending inline F10 approval card for this session so we visually verify it too!
  const approvalRunId = 'smoke-approval-run';
  putRecord('runs', approvalRunId, {
    id: approvalRunId,
    request: {
      requestId: 'smoke-app-req',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
    },
    status: 'waiting_approval',
    lastSeq: 1,
    createdAt: now - 100,
    text: '',
  });
  putRecord('attention_requests', 'smoke-att-1', {
    id: 'smoke-att-1',
    version: 1,
    kind: 'approval',
    runId: approvalRunId,
    status: 'pending',
    createdAt: now - 100,
    expiresAt: now + 3600_000,
    details: {
      type: 'local_mcp_tool',
      toolName: 'mcp_linear_create_issue',
      toolLabel: 'create_issue',
      destination: 'Linear',
      argumentSummary: '{"title":"Finalize Q4 launch checklist","priority":"high"}',
    },
  });
  db.close();

  // 1. Navigate to BOT page (Wide, Light, ZH) and inspect Rich Markdown + Steps + Inline Approval + Inspector
  await setPrefs('zh-CN', 'light');
  await go(`bots/${bot.id}/${session.id}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.md-table').waitFor();
  await page.locator('.md-mermaid-canvas svg').waitFor({ timeout: 15_000 });
  await page.locator('.inline-attention-card').waitFor();

  // Verify popovers are closed by default
  assert.equal(await page.locator('.session-popover').count(), 0, 'session popover must be hidden by default');
  assert.equal(await page.locator('.context-popover').count(), 0, 'context popover must be hidden by default');

  // Verify Inspector workspace path & actions are both visible and unclipped
  const changeBtnBox = await page.locator('.inspector-inline-actions .text-link').first().boundingBox();
  assert.ok(changeBtnBox && changeBtnBox.width > 12, 'Inspector workspace Change button must be visible and unclipped');

  // Expand reasoning & steps bar to inspect its visual polish + inline approval card
  await page.locator('.message-steps-toggle').click();
  await page.locator('.step-row').first().waitFor();
  await shot('01-bot-chat-zh-light-wide.png', [1360, 880]);

  // Collapse steps and scroll transcript to bottom to inspect rich Markdown (table + KaTeX + highlighted code + Mermaid)
  await page.locator('.message-steps-toggle').click();
  await page.locator('.md-mermaid-canvas svg').scrollIntoViewIfNeeded();
  await shot('01b-rich-markdown-zh-light.png');

  // 2. Test Context Gauge popover anchored above composer-end
  await page.locator('.context-gauge-trigger').click();
  await page.locator('.context-popover-body').waitFor();
  const gaugeBox = await page.locator('.context-gauge-trigger').boundingBox();
  const ctxPopBox = await page.locator('.context-popover').boundingBox();
  assert.ok(
    gaugeBox && ctxPopBox && ctxPopBox.y + ctxPopBox.height <= gaugeBox.y + 4,
    `context popover must anchor above trigger: gauge=${JSON.stringify(gaugeBox)} pop=${JSON.stringify(ctxPopBox)}`,
  );
  assert.ok(
    ctxPopBox.x > 400,
    `context popover must anchor near right edge of composer: pop=${JSON.stringify(ctxPopBox)}`,
  );
  await shot('02-context-gauge-popover.png');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.context-popover').count(), 0, 'Escape must close context popover');

  // 3. Test lightweight Session Popover anchored below header button
  await page.locator('.session-popover-wrap > button').click();
  await page.locator('.session-popover-list').waitFor();
  const sessBtnBox = await page.locator('.session-popover-wrap > button').boundingBox();
  const sessPopBox = await page.locator('.session-popover').boundingBox();
  assert.ok(
    sessBtnBox && sessPopBox && sessPopBox.y >= sessBtnBox.y + sessBtnBox.height - 2,
    `session popover must anchor below header button: btn=${JSON.stringify(sessBtnBox)} pop=${JSON.stringify(sessPopBox)}`,
  );
  assert.ok(sessPopBox.x > 400, `session popover must anchor near header button: pop=${JSON.stringify(sessPopBox)}`);
  await shot('03-session-popover.png');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.session-popover').count(), 0, 'Escape must close session popover');

  // 4. Test Attachment Lightbox Preview
  await page.locator('.attachment-chip').first().scrollIntoViewIfNeeded();
  await page.locator('.attachment-chip').first().click();
  await page.locator('.attachment-lightbox-img').waitFor();
  await shot('04-attachment-lightbox.png');
  await page.keyboard.press('Escape');

  // 5. Switch to Dark EN + Wide & Narrow desktop width to check dark contrast & responsive layout
  await setPrefs('en', 'dark');
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.md-table').waitFor();
  await page.locator('.md-mermaid-canvas svg').waitFor({ timeout: 15_000 });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.locator('.md-mermaid-canvas svg').scrollIntoViewIfNeeded();
  await shot('05-bot-chat-en-dark-wide.png', [1360, 880]);
  await shot('06-bot-chat-en-dark-narrow.png', [760, 820]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('SINGLE_BOT_P0_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
