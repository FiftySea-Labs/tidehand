import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-batch-b-evidence-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-batch-b-profile-'));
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
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(evidence, name), animations: 'disabled' });
  };

  // 1. Seed BOT and conversation with interactive HTML Artifact UiBlock + SVG code fence
  const bot = await invoke('bots.save', {
    name: 'Canvas',
    summary: 'Visual prototyping & UI review companion',
    role: 'Build self-contained HTML previews and review annotated screenshots.',
    avatarColor: 'coral',
  });
  const session = await invoke('conversations.create', {
    botId: bot.id,
    title: '视觉沙箱与标注验收',
  });

  const interactiveHtml = `<!doctype html>
<html>
<head>
<style>
  body {
    padding: 18px;
    background: var(--th-bg);
    color: var(--th-fg);
    font-family: var(--th-font-sans);
  }
  .panel {
    border: 1px solid var(--th-border);
    background: var(--th-surface);
    border-radius: 14px;
    padding: 16px;
    display: grid;
    gap: 12px;
  }
  .head { display: flex; justify-content: space-between; align-items: center; }
  .pill {
    font-size: 12px; padding: 3px 10px; border-radius: 99px;
    border: 1px solid var(--th-border); color: var(--th-muted);
  }
  .bars { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; align-items: end; height: 96px; }
  .bar-col { display: grid; gap: 6px; justify-items: center; }
  .bar { width: 100%; border-radius: 8px; background: var(--th-accent); transition: height 180ms ease; }
  .bar-lbl { font-size: 11px; color: var(--th-muted); }
  .foot { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--th-muted); }
  button {
    border: 0; border-radius: 99px; padding: 6px 14px; font-size: 12.5px; font-weight: 500;
    background: var(--th-action); color: var(--th-on-action); cursor: pointer;
  }
</style>
</head>
<body>
  <div class="panel">
    <div class="head">
      <strong>Q4 转化漏斗交互原型</strong>
      <span class="pill" id="guard-status">Checking guard…</span>
    </div>
    <div class="bars">
      <div class="bar-col"><div class="bar" style="height:82px"></div><span class="bar-lbl">访问 100%</span></div>
      <div class="bar-col"><div class="bar" style="height:64px"></div><span class="bar-lbl">注册 78%</span></div>
      <div class="bar-col"><div class="bar" id="active-bar" style="height:44px"></div><span class="bar-lbl" id="active-lbl">激活 54%</span></div>
      <div class="bar-col"><div class="bar" style="height:28px"></div><span class="bar-lbl">留存 34%</span></div>
    </div>
    <div class="foot">
      <span id="theme-readout">scheme</span>
      <button id="boost-btn" type="button">模拟优化 +6% (<span id="clicks">0</span>)</button>
    </div>
  </div>
  <script>
    const webrtcBlocked = typeof window.RTCPeerConnection === 'undefined';
    const mediaBlocked = typeof navigator.mediaDevices === 'undefined';
    const iframeGuarded = typeof HTMLIFrameElement.prototype.contentWindow === 'undefined';
    document.getElementById('guard-status').textContent =
      (webrtcBlocked && mediaBlocked && iframeGuarded) ? '零出网沙箱 · WebRTC 已阻断' : 'GUARD_FAIL';
    let clicks = 0;
    document.getElementById('boost-btn').addEventListener('click', () => {
      clicks++;
      document.getElementById('clicks').textContent = String(clicks);
      const pct = Math.min(92, 54 + clicks * 6);
      document.getElementById('active-bar').style.height = Math.round(pct * 0.85) + 'px';
      document.getElementById('active-lbl').textContent = '激活 ' + pct + '%';
    });
    function refreshScheme() {
      const scheme = document.documentElement.dataset.theme || getComputedStyle(document.documentElement).colorScheme || 'light';
      document.getElementById('theme-readout').textContent = '主题同步: ' + scheme;
    }
    refreshScheme();
    window.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'artifact/theme-changed') setTimeout(refreshScheme, 20);
    });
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
  const userMsg = {
    id: 'msg-b-u1',
    botId: bot.id,
    sessionId: session.id,
    seq: 1,
    role: 'user',
    text: '帮我做一个离线可交互的 Q4 转化漏斗原型，顺便附一个 SVG 徽标示例。',
    createdAt: now - 4000,
  };
  const assistantMsg = {
    id: 'msg-b-a1',
    botId: bot.id,
    sessionId: session.id,
    seq: 2,
    role: 'assistant',
    text: [
      '已在隔离沙箱中生成交互原型（支持点击模拟优化与主题自动联动），同时附上可切换预览的 SVG 代码围栏：',
      '',
      '```svg',
      '<svg width="240" height="64" viewBox="0 0 240 64" xmlns="http://www.w3.org/2000/svg">',
      '  <rect x="4" y="4" width="232" height="56" rx="28" fill="none" stroke="currentColor" stroke-width="2" opacity="0.35"/>',
      '  <circle cx="36" cy="32" r="14" fill="#c94630"/>',
      '  <text x="64" y="38" fill="currentColor" font-family="sans-serif" font-size="16" font-weight="600">TideHand Sandbox</text>',
      '</svg>',
      '```',
    ].join('\n'),
    uiBlocks: [
      {
        id: 'html-artifact:demo-1',
        kind: 'html_artifact',
        title: 'Q4 转化漏斗交互原型',
        html: interactiveHtml,
        height: 250,
        source: 'tool',
      },
    ],
    createdAt: now - 2000,
  };
  putRecord('messages', userMsg.id, userMsg);
  putRecord('messages', assistantMsg.id, assistantMsg);
  putRecord('bot_sessions', session.id, {
    ...session,
    nextSeq: 3,
    completedSeq: 1,
    updatedAt: now,
  });
  db.close();

  // Navigate & verify Light Mode HTML sandbox
  await setThemeMode('light');
  await setLanguage('zh-CN');
  await go(`bots/${bot.id}/${session.id}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke && document.documentElement.lang === 'zh-CN');
  await page.waitForSelector('.artifact-iframe', { timeout: 10_000 });

  const sandboxAttr = await page.locator('.artifact-iframe').first().getAttribute('sandbox');
  assert.equal(sandboxAttr, 'allow-scripts allow-forms');
  const iframeSrc = await page.locator('.artifact-iframe').first().getAttribute('src');
  assert.ok(iframeSrc?.startsWith('tidehand-artifact://sandbox/'), `Unexpected iframe src: ${iframeSrc}`);

  // Verify DEVICE_SURFACE_GUARD & interactive button inside sandboxed iframe
  const artifactFrame = page.frameLocator('.artifact-iframe').first();
  await artifactFrame.locator('#guard-status').waitFor({ state: 'visible' });
  const guardText = await artifactFrame.locator('#guard-status').textContent();
  assert.equal(guardText, '零出网沙箱 · WebRTC 已阻断');
  await artifactFrame.locator('#boost-btn').click();
  assert.equal(await artifactFrame.locator('#clicks').textContent(), '1');

  // Toggle the SVG code fence from Code -> Preview
  const svgPreviewBtn = page
    .locator('.artifact-card')
    .filter({ hasText: 'SVG' })
    .locator('.artifact-mode-group button')
    .first();
  await svgPreviewBtn.click();
  await page.waitForFunction(() => document.querySelectorAll('.artifact-iframe').length >= 2);
  await shot('01-html-sandbox-light.png', [1320, 860]);

  // 2. Switch to Dark Mode via authoritative host appearance IPC and confirm live theme sync into iframe
  await setThemeMode('dark');
  await artifactFrame.locator('#theme-readout').waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  const darkThemeReadout = await artifactFrame.locator('#theme-readout').textContent();
  assert.ok(darkThemeReadout?.includes('dark'), `Expected live dark sync inside iframe, got: ${darkThemeReadout}`);
  await shot('02-html-sandbox-dark.png', [1320, 860]);

  // 3. Test Non-Destructive Image Annotation flow in Light Mode
  await setThemeMode('light');

  // Synthesize a clean checkout UI mockup PNG inside the page and paste it into the composer textarea
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 600;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f8f6f2';
    ctx.fillRect(0, 0, 960, 600);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(60, 56, 840, 488);
    ctx.strokeStyle = '#dedad4';
    ctx.lineWidth = 2;
    ctx.strokeRect(60, 56, 840, 488);
    ctx.fillStyle = '#181818';
    ctx.font = '600 28px -apple-system, sans-serif';
    ctx.fillText('Checkout Summary · TideHand Pro', 100, 120);
    ctx.fillStyle = '#6a6a6a';
    ctx.font = '400 20px -apple-system, sans-serif';
    ctx.fillText('Annual Team Plan (5 seats)', 100, 196);
    ctx.fillStyle = '#181818';
    ctx.font = '700 26px -apple-system, sans-serif';
    ctx.fillText('$1,440.00 / yr', 100, 240);
    ctx.fillStyle = '#c94630';
    ctx.fillRect(620, 420, 220, 56);
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 20px -apple-system, sans-serif';
    ctx.fillText('Confirm Order', 662, 455);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const file = new File([blob], 'checkout.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const textarea = document.querySelector('.live-composer textarea');
    const pasteEvent = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    textarea.dispatchEvent(pasteEvent);
  });

  await page.waitForSelector('.staged-chip-annotate', { timeout: 10_000 });
  await page.locator('.staged-chip-annotate').first().click();
  await page.waitForSelector('.annotator-svg', { timeout: 10_000 });
  await page.waitForTimeout(250);

  const svgBox = await page.locator('.annotator-svg').boundingBox();
  assert.ok(svgBox && svgBox.width > 100 && svgBox.height > 100, 'Annotator SVG must have non-zero size');

  // Draw 1: Freehand red circle-like underline
  await page.mouse.move(svgBox.x + svgBox.width * 0.12, svgBox.y + svgBox.height * 0.44);
  await page.mouse.down();
  await page.mouse.move(svgBox.x + svgBox.width * 0.24, svgBox.y + svgBox.height * 0.46, { steps: 6 });
  await page.mouse.move(svgBox.x + svgBox.width * 0.36, svgBox.y + svgBox.height * 0.43, { steps: 6 });
  await page.mouse.up();

  // Draw 2: Amber rectangle around price
  await page.locator('.annotator-tool-btn', { hasText: '框选' }).click();
  await page.locator('.annotator-color-dot.is-swatch-amber').click();
  await page.mouse.move(svgBox.x + svgBox.width * 0.09, svgBox.y + svgBox.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(svgBox.x + svgBox.width * 0.38, svgBox.y + svgBox.height * 0.44, { steps: 6 });
  await page.mouse.up();

  // Draw 3: Cobalt arrow pointing to Confirm Order CTA
  await page.locator('.annotator-tool-btn', { hasText: '箭头' }).click();
  await page.locator('.annotator-color-dot.is-swatch-cobalt').click();
  await page.mouse.move(svgBox.x + svgBox.width * 0.5, svgBox.y + svgBox.height * 0.58);
  await page.mouse.down();
  await page.mouse.move(svgBox.x + svgBox.width * 0.66, svgBox.y + svgBox.height * 0.72, { steps: 6 });
  await page.mouse.up();

  // Draw 4: Red text note
  await page.locator('.annotator-tool-btn', { hasText: '文字' }).click();
  await page.locator('.annotator-color-dot.is-swatch-red').click();
  await page.mouse.click(svgBox.x + svgBox.width * 0.41, svgBox.y + svgBox.height * 0.36);
  const noteInput = page.locator('.annotator-text-popover input');
  await noteInput.waitFor({ state: 'visible' });
  await noteInput.fill('价格折行了');
  await noteInput.press('Enter');
  await page.waitForSelector('.annotator-text-badge', { timeout: 5_000 });

  await shot('03-image-annotator-light.png', [1320, 860]);

  // Save non-destructive draft annotations and verify badge on composer chip
  await page.locator('.annotator-commit-group button', { hasText: '完成' }).click();
  await page.waitForSelector('.staged-chip-annotated', { timeout: 5_000 });
  const badgeText = await page.locator('.staged-chip-annotated').first().textContent();
  assert.ok(badgeText?.includes('4'), `Expected 4 annotation marks on chip, got: ${badgeText}`);

  // Send message to trigger atomic Canvas burn-in -> checkout-annotated.png + persisted annotationSummary
  await page.locator('.live-composer textarea').fill('请按截图上的 4 处标注优化排版');
  await page.locator('.send-button').click();
  await page.waitForFunction(
    () => {
      const chips = [...document.querySelectorAll('.message-attachments .attachment-chip-name')];
      return chips.some((el) => (el.textContent || '').includes('checkout-annotated.png'));
    },
    null,
    { timeout: 10_000 },
  );

  // Switch to Dark Mode and open the burned-in annotated image in lightbox to visually inspect burn-in output
  await setThemeMode('dark');
  await page
    .locator('.message-attachments .attachment-chip')
    .filter({ hasText: 'checkout-annotated.png' })
    .first()
    .click();
  await page.waitForSelector('.attachment-lightbox-img', { timeout: 10_000 });
  await shot('04-annotated-burned-dark.png', [1320, 860]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('SINGLE_BOT_BATCH_B_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
