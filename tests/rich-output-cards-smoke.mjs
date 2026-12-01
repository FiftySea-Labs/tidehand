import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';
import { compileInteractiveCard } from '../src/main/domains/interactive-card';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-rich-cards-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-rich-cards-profile-'));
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
  const shot = async (name, size) => {
    if (size) {
      const win = await desktop.browserWindow(page);
      await win.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await page.waitForFunction(([w]) => Math.abs(innerWidth - w) <= 4, size);
    }
    await page.waitForTimeout(450);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // Seed BOT and conversation using real `compileInteractiveCard` output + Mermaid + KaTeX + HTML artifact.
  const bot = await invoke('bots.save', {
    name: 'Release Copilot',
    summary: 'Deployment planning & interactive checks',
    role: 'Assist with release plans, architecture diagrams, and structured confirmation cards.',
    avatarColor: 'coral',
  });
  const session = await invoke('conversations.create', {
    botId: bot.id,
    title: '富文本与交互卡片验收',
  });

  const compiledFormCard = compileInteractiveCard({
    title: '发布参数确认',
    description: '请确认本次发布的目标环境、区域与版本号，点击主按钮后将回传到对话继续执行。',
    fields: [
      {
        id: 'env',
        type: 'single_select',
        label: '目标环境',
        required: true,
        defaultValue: 'staging',
        options: [
          { value: 'staging', label: 'Staging 预发' },
          { value: 'prod', label: 'Production 生产' },
        ],
      },
      {
        id: 'regions',
        type: 'multi_select',
        label: '发布区域',
        defaultValue: ['us'],
        options: [
          { value: 'us', label: '北美 US' },
          { value: 'eu', label: '欧洲 EU' },
          { value: 'ap', label: '亚太 AP' },
        ],
      },
      {
        id: 'tag',
        type: 'text',
        label: '发布版本 Tag',
        placeholder: '例如 v2.4.0',
        required: true,
      },
      {
        id: 'notify',
        type: 'toggle',
        label: '完成后通知发布群',
        defaultValue: true,
      },
    ],
    actions: [
      { id: 'deploy', label: '确认发布', style: 'primary' },
      { id: 'abort', label: '中止并回滚', style: 'danger' },
      { id: 'cancel', label: '暂不发布', style: 'secondary' },
    ],
  });

  const compiledConfirmCard = compileInteractiveCard({
    title: '清理过期构建缓存',
    description: '检测到 3 份超过 14 天的本地构建缓存（共 1.8 GB），是否立即清理？',
    actions: [
      { id: 'clean_now', label: '立即清理', style: 'danger' },
      { id: 'keep_cache', label: '保留缓存', style: 'secondary' },
    ],
  });

  const htmlPreview = `<!doctype html>
<html>
<head>
<style>
  body { margin: 0; padding: 14px; background: var(--th-bg); color: var(--th-fg); font-family: var(--th-font-sans); }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .stat { border: 1px solid var(--th-border); background: var(--th-surface); border-radius: 12px; padding: 12px; }
  .k { font-size: 11px; color: var(--th-muted); }
  .v { margin-top: 4px; font-size: 18px; font-weight: 600; color: var(--th-fg); }
  .accent { color: var(--th-accent); }
</style>
</head>
<body>
  <div class="grid">
    <div class="stat"><div class="k">成功率</div><div class="v accent">99.94%</div></div>
    <div class="stat"><div class="k">P95 延迟</div><div class="v">142 ms</div></div>
    <div class="stat"><div class="k">主题模式</div><div class="v" id="scheme-lbl">light</div></div>
  </div>
  <script>
    function sync() {
      const s = document.documentElement.dataset.theme || getComputedStyle(document.documentElement).colorScheme || 'light';
      document.getElementById('scheme-lbl').textContent = s;
    }
    sync();
    window.addEventListener('message', (e) => { if (e.data && e.data.type === 'artifact/theme-changed') setTimeout(sync, 20); });
  </script>
</body>
</html>`;

  const db = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const now = Date.now();
  const putRecord = (scope, id, body) => {
    db.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
      scope,
      id,
      JSON.stringify(body),
    );
  };

  putRecord('messages', 'msg-rc-u1', {
    id: 'msg-rc-u1',
    botId: bot.id,
    sessionId: session.id,
    seq: 1,
    role: 'user',
    text: '帮我梳理发布流水线、错误预算公式和实时指标，再给我一张参数确认卡。',
    createdAt: now - 5000,
  });

  putRecord('messages', 'msg-rc-a1', {
    id: 'msg-rc-a1',
    botId: bot.id,
    sessionId: session.id,
    seq: 2,
    role: 'assistant',
    userMessageId: 'msg-rc-u1',
    text: [
      '本次发布错误预算公式为 $B = (1 - \\text{SLO}) \\times N$，核心流水线如下：',
      '',
      '```mermaid',
      'flowchart LR',
      '  Build[构建] --> Verify[自动化验证] --> Canary[灰度发布] --> Prod[全量上线]',
      '```',
      '',
      '请在下方卡片确认本次发布参数。',
    ].join('\n'),
    uiBlocks: [
      {
        id: 'html-artifact:rc-metrics',
        kind: 'html_artifact',
        title: '发布健康度实时快照',
        html: htmlPreview,
        height: 120,
        source: 'tool',
      },
      compiledFormCard.block,
    ],
    createdAt: now - 3000,
    completedSeq: 1,
  });

  putRecord('bot_sessions', session.id, {
    ...session,
    nextSeq: 3,
    completedSeq: 1,
    updatedAt: now - 2000,
  });
  db.close();

  await setThemeMode('light');
  await setLanguage('zh-CN');
  await go(`bots/${bot.id}/${session.id}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke && document.documentElement.lang === 'zh-CN');
  await page.waitForSelector('.a2ui-card');
  await page.waitForSelector('.md-mermaid-canvas svg');
  await page.waitForSelector('.katex');
  await page.waitForSelector('.artifact-iframe');

  // Verify no horizontal overflow in Stone Light.
  const lightOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(lightOverflow <= 2, `Unexpected horizontal overflow in light mode: ${lightOverflow}px`);

  // Scroll transcript to bottom so the full interactive card (including action buttons) clears the composer.
  await page.evaluate(() => {
    const scroller = document.querySelector('.entity-scroll');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await shot('01-rich-card-light-active.png', [1320, 860]);

  // 1. Click primary button with required `tag` empty -> inline validation blocks submission.
  const deployBtn = page.locator('.a2ui-card .a2ui-btn.is-primary').first();
  await deployBtn.click();
  await page.waitForSelector('.a2ui-error');
  const errText = await page.locator('.a2ui-error').textContent();
  assert.ok(errText?.includes('发布版本 Tag'), `Expected required field hint, got: ${errText}`);
  assert.equal(await page.locator('.a2ui-submitted-pill').count(), 0);

  // 2. Fill required field, select Production & EU, then submit.
  await page.locator('.a2ui-choice-chip', { hasText: 'Production 生产' }).click();
  await page.locator('.a2ui-choice-chip', { hasText: '欧洲 EU' }).click();
  await page.locator('.a2ui-card input[type="text"]').fill('v2.4.0');
  await deployBtn.click();

  await page.waitForSelector('.a2ui-submitted-pill');
  const submittedText = await page.locator('.a2ui-submitted-pill').textContent();
  assert.ok(submittedText?.includes('deploy'), `Expected submitted pill with deploy, got: ${submittedText}`);

  // Wait for user message echo `[A2UI Action] deploy (...)` to appear in conversation.
  await page.waitForFunction(() => {
    const texts = [...document.querySelectorAll('.message-user')].map((el) => el.textContent || '');
    return texts.some((t) => t.includes('[A2UI Action]') && t.includes('v2.4.0') && t.includes('prod'));
  });
  // Verify submitted card retains the exact submitted choices and input values after refreshHostViews().
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.a2ui-card input[type="text"]').first().inputValue(), 'v2.4.0');
  assert.equal(
    await page.locator('.a2ui-choice-chip', { hasText: 'Production 生产' }).getAttribute('aria-pressed'),
    'true',
  );
  await page.locator('.a2ui-card').first().scrollIntoViewIfNeeded();
  await shot('02-rich-card-light-submitted.png', [1320, 860]);

  // Verify submittedAction persisted in host SQLite store.
  const pageData = await invoke('conversations.page', { botId: bot.id, sessionId: session.id, limit: 20 });
  const persistedAssistant = pageData.items.find((m) => m.id === 'msg-rc-a1');
  const persistedCard = persistedAssistant?.uiBlocks?.find((b) => b.id === compiledFormCard.block.id);
  assert.equal(persistedCard?.submittedAction?.name, 'deploy');

  // 3. Seed an unsubmitted confirmation card in a second message and inspect Stone Dark mode.
  const db2 = new DatabaseSync(join(profile, 'workspace', 'workspace.sqlite'));
  const maxSeq = pageData.items.reduce((m, item) => Math.max(m, item.seq), 0);
  db2.prepare('INSERT OR REPLACE INTO records (scope, id, body) VALUES (?, ?, ?)').run(
    'messages',
    'msg-rc-a2',
    JSON.stringify({
      id: 'msg-rc-a2',
      botId: bot.id,
      sessionId: session.id,
      seq: maxSeq + 1,
      role: 'assistant',
      text: '已收到生产发布参数。开始前发现过期本地构建缓存，是否顺便清理？',
      uiBlocks: [compiledConfirmCard.block],
      createdAt: Date.now(),
    }),
  );
  db2.close();

  await setThemeMode('dark');
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.waitForSelector('.a2ui-card');
  await page.locator('.a2ui-card').last().scrollIntoViewIfNeeded();

  // Verify persisted submitted pill AND submitted field values survived full page reload.
  assert.ok(
    (await page.locator('.a2ui-submitted-pill').count()) >= 1,
    'Expected persisted submitted pill after reload',
  );
  assert.equal(await page.locator('.a2ui-card input[type="text"]').first().inputValue(), 'v2.4.0');
  assert.equal(
    await page.locator('.a2ui-choice-chip', { hasText: 'Production 生产' }).getAttribute('aria-pressed'),
    'true',
  );
  assert.ok((await page.locator('.a2ui-btn.is-danger').count()) >= 1, 'Expected danger action button');

  const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(darkOverflow <= 2, `Unexpected horizontal overflow in dark mode: ${darkOverflow}px`);

  await shot('03-rich-card-dark-mode.png', [1320, 860]);

  assert.deepEqual(errors, [], `Unexpected renderer page errors: ${errors.join('; ')}`);
  console.log(
    JSON.stringify(
      {
        ok: true,
        evidence,
        screenshots: [
          '01-rich-card-light-active.png',
          '02-rich-card-light-submitted.png',
          '03-rich-card-dark-mode.png',
        ],
        submittedAction: persistedCard?.submittedAction,
      },
      null,
      2,
    ),
  );
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
