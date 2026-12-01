import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-batch-c-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-batch-c-profile-'));
await mkdir(evidence, { recursive: true });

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
  const setLanguage = async (language) =>
    page.evaluate((lang) => {
      const existing = JSON.parse(localStorage.getItem('tidehand.preferences') || '{}');
      localStorage.setItem('tidehand.preferences', JSON.stringify({ ...existing, language: lang }));
      document.documentElement.lang = lang;
      window.tidehand.setPresentation(lang, existing.theme || 'light');
    }, language);
  const setThemeMode = async (mode) => {
    await invoke('appearance.update', { mode });
    const target = mode === 'dark' ? 'dark' : 'light';
    await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, target);
  };
  const setSize = async (width, height) => {
    const win = await desktop.browserWindow(page);
    await win.evaluate((w, [wd, ht]) => w.setSize(wd, ht), [width, height]);
    await page.waitForFunction(([wd]) => Math.abs(innerWidth - wd) <= 8, [width]);
  };
  const shot = async (name, size) => {
    if (size) await setSize(size[0], size[1]);
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // 1. Seed a BOT with two rich conversations for Side Question & Side-by-Side Split View verification
  const bot = await invoke('bots.save', {
    name: 'Atlas',
    summary: 'Architecture review & comparison companion',
    role: 'Help review product designs and compare solution trade-offs concisely.',
    avatarColor: 'slate',
  });
  const s1 = await invoke('conversations.create', { botId: bot.id, title: '方案 A：零包体按需听写' });
  const s2 = await invoke('conversations.create', { botId: bot.id, title: '方案 B：三栏极简分屏门禁' });

  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const now = Date.now();
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };
  putRecord('messages', 'bc-m1', {
    id: 'bc-m1',
    botId: bot.id,
    sessionId: s1.id,
    seq: 1,
    role: 'user',
    text: '为什么语音听写不直接把 sherpa-onnx 塞进主安装包？',
    createdAt: now - 6000,
  });
  putRecord('messages', 'bc-m2', {
    id: 'bc-m2',
    botId: bot.id,
    sessionId: s1.id,
    seq: 2,
    role: 'assistant',
    text: '将 `libonnxruntime.dylib` 等运行库打进 DMG 会凭空膨胀约 35 MB；改为按需下载至本地数据目录并配 60 秒空闲自动卸载，既实现 0 MB 包体增量，又保证离线中英混说 <150ms 延迟。',
    createdAt: now - 5000,
  });
  putRecord('messages', 'bc-m3', {
    id: 'bc-m3',
    botId: bot.id,
    sessionId: s2.id,
    seq: 1,
    role: 'user',
    text: '宽窗并排分屏怎么避免把界面挤成四栏？',
    createdAt: now - 4000,
  });
  putRecord('messages', 'bc-m4', {
    id: 'bc-m4',
    botId: bot.id,
    sessionId: s2.id,
    seq: 2,
    role: 'assistant',
    text: '主内容区严格设置 `>= 1040px` 门禁，每栏保底 460px 并以 1px 细线拖拽调宽；开启分屏时右侧 Inspector 自动切为按需浮层，屏幕内永远不超过 3 列。',
    createdAt: now - 3000,
  });
  putRecord('bot_sessions', s1.id, { ...s1, nextSeq: 3, completedSeq: 1, updatedAt: now - 5000 });
  putRecord('bot_sessions', s2.id, { ...s2, nextSeq: 3, completedSeq: 1, updatedAt: now - 3000 });
  db.close();

  // Screenshot 1: Stateless Side Question inside Right Rail (Light, 1360x860)
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await go(`bots/${bot.id}/${s1.id}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke && document.documentElement.lang === 'zh-CN');
  await page.waitForSelector('.message-bot', { timeout: 10_000 });

  // Hover assistant message and open More menu to click "侧问此段"
  await page.locator('.message-bot').first().hover();
  await page.locator('.message-bot .msg-action-more-btn').first().click();
  await page.locator('.message-bot .msg-more-menu button[title="侧问此段"]').first().click();
  await page.waitForSelector('.side-q-root', { timeout: 8_000 });
  await page.waitForSelector('.side-q-staged-quote', { timeout: 5_000 });
  await page.locator('.side-q-form textarea').fill('60 秒空闲回收具体能释放多少内存？');
  // Verify mic button exists right next to ContextGauge in composer
  assert.equal(await page.locator('.dictation-mic-btn').count(), 1);
  await shot('01-side-question-light.png', [1360, 860]);

  // Screenshot 2: Wide-Viewport (1440x860) Side-by-Side Split View + Inspector Auto-Overlay
  await setSize(1440, 860);
  await page.waitForTimeout(250);
  await page.locator('.session-popover-wrap > button').click();
  await page.waitForSelector('.session-popover', { timeout: 5_000 });
  const splitRow = page.locator('.session-row', { hasText: '方案 B' }).first();
  await splitRow.hover();
  await splitRow.locator('button[title="在右侧并排打开"]').click();
  await page.waitForSelector('.bot-split-container', { timeout: 8_000 });
  await page.waitForSelector('.bot-split-secondary .message-bot', { timeout: 8_000 });
  // Verify Inspector is NOT docked (<= 3 columns guarantee)
  const hasDockedInspector = await page.locator('.entity-workspace.has-inspector').count();
  assert.equal(hasDockedInspector, 0, 'Split view must force Inspector into overlay mode (never 4 columns)');
  await shot('02-split-view-wide-light.png', [1440, 860]);

  // Verify narrow viewport (< 1040px workspace) auto-collapses split view cleanly back to single column
  await setSize(1020, 820);
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.bot-split-container').count(), 0, 'Narrow window must auto-collapse split view');

  // Re-widen to 1440px and confirm split view automatically restores, then capture Dark Mode split view
  await setThemeMode('dark');
  await setSize(1440, 860);
  await page.waitForSelector('.bot-split-container', { timeout: 8_000 });
  await shot('03-split-view-dark.png', [1440, 860]);

  // Screenshot 4: Settings -> Voice Input (Local Offline dual-track panel, Dark Mode)
  await go('settings/voice');
  await page.waitForSelector('.dictation-settings', { timeout: 10_000 });
  await page.locator('.dictation-settings .choices button', { hasText: '本机离线' }).click();
  await page.waitForSelector('.dictation-model-list', { timeout: 5_000 });
  await shot('04-voice-settings-dark.png', [1320, 860]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('SINGLE_BOT_BATCH_C_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
