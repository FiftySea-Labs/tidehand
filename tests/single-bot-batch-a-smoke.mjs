import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-batch-a-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-batch-a-profile-'));
const workspaceDir = await mkdtemp(join(tmpdir(), 'tidehand-batch-a-ws-'));
await mkdir(evidence, { recursive: true });
await writeFile(join(workspaceDir, 'README.md'), '# TideHand\nInitial line\nUpdated by BOT\n', 'utf8');
await writeFile(join(workspaceDir, 'config.json'), '{\n  "mode": "strict"\n}\n', 'utf8');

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
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // 1. Seed BOT with starter prompts & workspace
  const bot = await invoke('bots.save', {
    name: 'Harbor',
    summary: 'Batch A workspace coding & memory companion',
    role: 'Assist with safe workspace edits and structured memory.',
    avatarColor: 'coral',
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
    starterPrompts: ['梳理今天的核心优先级', '检查工作区最近的配置变更', '起草本周发布回滚预案'],
  });

  // Seed essential + searchable memories for MemoryPanel verification
  await invoke('memory.save', { botId: bot.id, text: '回复保持极简中文，先给结论再给细节。', tier: 'essential' });
  await invoke('memory.save', {
    botId: bot.id,
    text: '历史发布 checklist 存放在 docs/release-notes.md。',
    tier: 'searchable',
  });

  // Screenshot 1: Empty conversation with Starter Prompts + MemoryPanel tiered budget (Light, Chinese)
  await setPrefs('zh-CN', 'light');
  await go(`bots/${bot.id}/new`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.waitForSelector('.starter-pill');
  const memoryTab = page.locator('.workspace-inspector button:has-text("记忆")');
  if (await memoryTab.count()) await memoryTab.first().click();
  await page.waitForSelector('.memory-budget-bar');
  await shot('01-starter-and-memory-light.png', [1320, 860]);

  // 2. Seed a conversation with a TurnChangesCard + steered badge
  const session = await invoke('conversations.create', { botId: bot.id, title: '配置安全加固' });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const now = Date.now();
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };

  const userMsgId = 'ba-msg-u1';
  const runId = 'ba-run-1';
  const changeSetId = 'ba-cs-1';
  putRecord('messages', userMsgId, {
    id: userMsgId,
    botId: bot.id,
    sessionId: session.id,
    seq: 1,
    role: 'user',
    text: '把 README.md 补上更新记录，并新建 config.json 设为 strict 模式。',
    runId,
    createdAt: now - 5000,
  });
  putRecord('messages', 'ba-msg-u2-steer', {
    id: 'ba-msg-u2-steer',
    botId: bot.id,
    sessionId: session.id,
    seq: 2,
    role: 'user',
    text: '顺便把 config.json 缩进保持 2 空格。',
    runId,
    steered: true,
    createdAt: now - 4000,
  });
  putRecord('messages', 'ba-msg-a1', {
    id: 'ba-msg-a1',
    botId: bot.id,
    sessionId: session.id,
    seq: 3,
    role: 'assistant',
    text: '已完成两处工作区文件更新（已按 2 空格缩进），你可以在下方直接查看红绿 Diff 或一键撤销本轮改动。',
    runId,
    userMessageId: userMsgId,
    completedSeq: 1,
    createdAt: now - 3000,
  });
  putRecord('runs', runId, {
    id: runId,
    request: {
      requestId: 'ba-req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'edit', messageId: userMsgId },
    },
    status: 'succeeded',
    lastSeq: 2,
    createdAt: now - 5000,
    endedAt: now - 3000,
    text: 'done',
    steps: [
      {
        id: 's1',
        kind: 'tool',
        name: 'edit_file',
        label: 'Edit README.md',
        status: 'confirmed',
        startedAt: now - 4500,
        endedAt: now - 4200,
      },
      {
        id: 's2',
        kind: 'tool',
        name: 'write_file',
        label: 'Write config.json',
        status: 'confirmed',
        startedAt: now - 4100,
        endedAt: now - 3800,
      },
    ],
  });
  putRecord('bot_sessions', session.id, {
    ...session,
    nextSeq: 4,
    completedSeq: 1,
    updatedAt: now - 3000,
  });

  const unifiedReadme = `Index: a/README.md\n===================================================================\n--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,3 @@\n # TideHand\n Initial line\n+Updated by BOT\n`;
  const unifiedConfig = `Index: /dev/null\n===================================================================\n--- /dev/null\n+++ b/config.json\n@@ -0,0 +1,3 @@\n+{\n+  "mode": "strict"\n+}\n`;
  putRecord('turn_change_sets', changeSetId, {
    id: changeSetId,
    botId: bot.id,
    sessionId: session.id,
    runId,
    anchorMessageId: userMsgId,
    cwd: workspaceDir,
    source: 'controlled-cow',
    state: 'complete',
    workspaceState: 'applied',
    isReversible: true,
    incompleteReasons: [],
    files: [
      { path: 'README.md', status: 'modified', additions: 1, deletions: 0 },
      { path: 'config.json', status: 'added', additions: 3, deletions: 0 },
    ],
    fileCount: 2,
    additions: 4,
    deletions: 0,
    createdAt: now - 4500,
    completedAt: now - 3200,
  });
  const tcDir = join(profile, 'workspace', 'turn-changes', session.id);
  await mkdir(tcDir, { recursive: true });
  await writeFile(
    join(tcDir, `${changeSetId}.json`),
    JSON.stringify({
      version: 1,
      reversibleFormat: 'exact-text-v1',
      id: changeSetId,
      botId: bot.id,
      sessionId: session.id,
      runId,
      anchorMessageId: userMsgId,
      cwd: workspaceDir,
      unifiedDiff: `${unifiedReadme}\n${unifiedConfig}`,
      files: [
        {
          path: 'README.md',
          status: 'modified',
          beforeExists: true,
          beforeText: '# TideHand\nInitial line\n',
          afterExists: true,
          afterText: '# TideHand\nInitial line\nUpdated by BOT\n',
          additions: 1,
          deletions: 0,
          unifiedDiff: unifiedReadme,
        },
        {
          path: 'config.json',
          status: 'added',
          beforeExists: false,
          beforeText: '',
          afterExists: true,
          afterText: '{\n  "mode": "strict"\n}\n',
          additions: 3,
          deletions: 0,
          unifiedDiff: unifiedConfig,
        },
      ],
    }),
    'utf8',
  );
  db.close();

  // Screenshot 2: TurnChangesCard + Steered user badge (Light)
  await go(`bots/${bot.id}/${session.id}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.waitForSelector('.turn-changes-card');
  await shot('02-turn-changes-light.png', [1320, 860]);

  // Screenshot 3: Diff Modal (Dark via authoritative appearance.update)
  await invoke('appearance.update', { mode: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.locator('.turn-changes-card button:has-text("查看 Diff")').click();
  await page.waitForSelector('.turn-diff-viewer');
  await shot('03-diff-modal-dark.png', [1320, 860]);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // Screenshot 4: Rewind Preview Modal (Dark)
  const userRow = page.locator(`[data-message-id="${userMsgId}"]`);
  await userRow.hover();
  await userRow.locator('button[title*="Rewind"]').click();
  await page.waitForSelector('.rewind-modal');
  await shot('04-rewind-modal-dark.png', [1320, 860]);

  assert.equal(errors.length, 0, `renderer page errors: ${errors.join('; ')}`);
  console.log('SINGLE_BOT_BATCH_A_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
