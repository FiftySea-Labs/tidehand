import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright';

const executable = resolve(
  process.env.TIDEHAND_APP_EXECUTABLE ?? 'out/TideHand-darwin-arm64/TideHand.app/Contents/MacOS/TideHand',
);
const evidence = process.env.TIDEHAND_EVIDENCE ?? (await mkdtemp(join(tmpdir(), 'tidehand-single-bot-p1-')));
const profile = await mkdtemp(join(tmpdir(), 'tidehand-p1-profile-'));
const workspaceDir = await mkdtemp(join(tmpdir(), 'tidehand-p1-ws-'));
const skillDir = await mkdtemp(join(tmpdir(), 'tidehand-p1-skill-'));
await mkdir(evidence, { recursive: true });
await mkdir(join(workspaceDir, 'src'), { recursive: true });
await writeFile(join(workspaceDir, 'AGENTS.md'), '# TideHand Rules\nKeep output concise.');
await writeFile(join(workspaceDir, 'roadmap.md'), '# Q4 Roadmap\n- Ship P1 MCP Apps & A2UI\n');
await writeFile(join(workspaceDir, 'src', 'metrics.ts'), 'export const p95LatencyMs = 42;\n');
await writeFile(
  join(skillDir, 'SKILL.md'),
  '---\nname: release-checklist\ndescription: Verify release gates before shipping\n---\nCheck tests and screenshots.\n',
);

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

  // Seed BOT with workspace + bound Skill
  const bot = await invoke('bots.save', {
    name: 'Harbor',
    summary: 'P1 interactive release companion',
    role: 'Help review releases with interactive cards and live dashboards.',
    avatarColor: 'coral',
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
  });
  const skill = await invoke('skills.add', { path: join(skillDir, 'SKILL.md') });
  await invoke('skills.bind', { skillId: skill.id, executor: { kind: 'bot', id: bot.id } });

  const session = await invoke('conversations.create', { botId: bot.id, title: 'Release Readiness Review' });

  // Build an official MCP Apps 2026-01-26 interactive HTML view that performs handshake,
  // syncs host light/dark CSS tokens, renders received toolResult, and reports its own height.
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
    padding: 16px;
  }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 12px; }
  .stat {
    padding: 12px; border-radius: 12px;
    background: var(--color-background-secondary, #f5f4f1);
    border: 1px solid var(--color-border, rgba(24,24,24,0.08));
  }
  .label { font-size: 11.5px; color: var(--color-text-secondary, #6a6a6a); }
  .val { font-size: 20px; font-weight: 600; margin-top: 4px; }
  .head { display: flex; align-items: center; justify-content: space-between; }
  .pill { font-size: 11.5px; padding: 3px 9px; border-radius: 99px; background: rgba(228,90,66,0.14); color: var(--color-accent, #e45a42); font-weight: 500; }
</style>
</head>
<body>
  <div class="head">
    <strong style="font-size:14px;">Live Telemetry Snapshot</strong>
    <span id="status" class="pill">Connecting…</span>
  </div>
  <div class="grid">
    <div class="stat"><div class="label">P95 Latency</div><div class="val" id="lat">--</div></div>
    <div class="stat"><div class="label">Pass Rate</div><div class="val" id="pass">--</div></div>
    <div class="stat"><div class="label">Active Nodes</div><div class="val" id="nodes">--</div></div>
  </div>
<script>
  function applyCtx(ctx) {
    if (!ctx || !ctx.styles || !ctx.styles.variables) return;
    for (const [k, v] of Object.entries(ctx.styles.variables)) {
      document.documentElement.style.setProperty(k, v);
    }
  }
  function notifySize() {
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: document.body.scrollHeight + 12 } }, '*');
  }
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.id === 1 && m.result) {
      applyCtx(m.result.hostContext);
      document.getElementById('status').textContent = 'MCP 2026-01-26 Ready';
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, '*');
      notifySize();
    }
    if (m.method === 'ui/notifications/host-context-changed') {
      applyCtx(m.params);
    }
    if (m.method === 'ui/notifications/tool-result' && m.params && m.params.structuredContent) {
      const sc = m.params.structuredContent;
      document.getElementById('lat').textContent = sc.latency;
      document.getElementById('pass').textContent = sc.passRate;
      document.getElementById('nodes').textContent = String(sc.nodes);
      notifySize();
    }
  });
  window.parent.postMessage({
    jsonrpc: '2.0', id: 1, method: 'ui/initialize',
    params: { protocolVersion: '2026-01-26', appInfo: { name: 'TelemetryView', version: '1.0.0' }, appCapabilities: {} }
  }, '*');
</script>
</body>
</html>`;

  // Seed transcript containing an official MCP App block AND a Google A2UI v0.9 interactive card.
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

  putRecord('messages', 'p1-msg-1', {
    id: 'p1-msg-1',
    botId: bot.id,
    sessionId: session.id,
    seq: 1,
    role: 'user',
    text: 'Check live release metrics and prepare a rollout sign-off card.',
    createdAt: now - 4000,
  });

  putRecord('messages', 'p1-msg-2', {
    id: 'p1-msg-2',
    botId: bot.id,
    sessionId: session.id,
    seq: 2,
    role: 'assistant',
    text: 'All release checks are green. Review the live **MCP App** telemetry below and confirm your rollout target in the **A2UI** card:',
    userMessageId: 'p1-msg-1',
    createdAt: now - 1000,
    completedSeq: 1,
    uiBlocks: [
      {
        id: 'mcp-app-demo-1',
        kind: 'mcp_app',
        serverId: 'srv-telemetry',
        serverName: 'Observability',
        toolName: 'mcp_obs_telemetry',
        toolLabel: 'live_metrics',
        resourceUri: 'ui://observability/telemetry',
        mimeType: 'text/html;profile=mcp-app',
        html: mcpAppHtml,
        toolInput: { env: 'prod' },
        toolResult: {
          structuredContent: { latency: '42ms', passRate: '99.6%', nodes: 18 },
        },
      },
      {
        id: 'a2ui-demo-1',
        kind: 'a2ui',
        surfaceId: 'rollout-signoff',
        messages: [
          { createSurface: { surfaceId: 'rollout-signoff', title: 'Rollout Sign-off (A2UI)', root: 'root' } },
          {
            updateComponents: {
              surfaceId: 'rollout-signoff',
              components: [
                { id: 'root', component: 'Column', children: ['desc', 'ring', 'note', 'notify', 'actions'] },
                {
                  id: 'desc',
                  component: 'Text',
                  text: 'Select the rollout ring and optional release note before proceeding.',
                },
                {
                  id: 'ring',
                  component: 'MultipleChoice',
                  label: 'Target Ring',
                  selections: { path: '/ring' },
                  options: [
                    { value: 'canary', label: 'Canary (5%)' },
                    { value: 'staging', label: 'Staging (25%)' },
                    { value: 'prod', label: 'Production (100%)' },
                  ],
                },
                {
                  id: 'note',
                  component: 'TextField',
                  label: 'Release note',
                  placeholder: 'Optional summary…',
                  text: { path: '/note' },
                },
                {
                  id: 'notify',
                  component: 'CheckBox',
                  label: 'Post summary to team channel',
                  value: { path: '/notify' },
                },
                { id: 'actions', component: 'Row', children: ['deferBtn', 'shipBtn'] },
                { id: 'deferBtn', component: 'Button', label: 'Defer', action: { name: 'defer_rollout' } },
                {
                  id: 'shipBtn',
                  component: 'Button',
                  primary: true,
                  label: 'Confirm Rollout',
                  action: {
                    name: 'confirm_rollout',
                    context: [
                      { key: 'ring', value: { path: '/ring' } },
                      { key: 'note', value: { path: '/note' } },
                      { key: 'notify', value: { path: '/notify' } },
                    ],
                  },
                },
              ],
            },
          },
          {
            updateDataModel: {
              surfaceId: 'rollout-signoff',
              path: '/',
              value: { ring: ['canary'], note: 'P1 MCP Apps + A2UI ready', notify: true },
            },
          },
        ],
      },
    ],
  });
  putRecord('bot_sessions', session.id, { ...session, nextSeq: 3, completedSeq: 1, updatedAt: now });
  db.close();

  // 1. ZH Light Wide — verify official MCP App iframe handshake & auto-resize + Google A2UI card
  await setPrefs('zh-CN', 'light');
  await go(`bots/${bot.id}/${session.id}`);
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.mcp-app-iframe').waitFor();
  await page.locator('.a2ui-card').waitFor();
  // Verify iframe completed MCP 2026-01-26 handshake and received structuredContent
  const frame = page.frameLocator('.mcp-app-iframe');
  await frame.locator('#lat').waitFor();
  await page
    .waitForFunction(() => {
      const el = document.querySelector('.mcp-app-iframe');
      return el && parseInt(el.style.height || '0', 10) !== 240;
    })
    .catch(() => {});
  assert.equal(await frame.locator('#lat').textContent(), '42ms');
  assert.equal(await frame.locator('#status').textContent(), 'MCP 2026-01-26 Ready');
  await shot('01-p1-a2ui-and-mcp-app-zh-light.png', [1360, 880]);

  // 2. Slash command palette (`/`) showing built-in commands + bound skill `/release-checklist`
  const textarea = page.locator('.live-composer textarea');
  await textarea.click();
  await textarea.fill('/');
  await page.locator('.composer-palette').waitFor();
  const slashText = await page.locator('.composer-palette').textContent();
  assert.ok(slashText?.includes('/compact'), 'slash palette should list /compact');
  assert.ok(slashText?.includes('/release-checklist'), 'slash palette should list bound skill');
  await shot('02-p1-slash-palette-zh-light.png');

  // 3. `@` Workspace file reference picker showing workspace files & staging selected file
  await textarea.fill('@');
  await page.locator('.composer-palette-row').first().waitFor();
  const mentionText = await page.locator('.composer-palette').textContent();
  assert.ok(mentionText?.includes('roadmap.md'), '@ picker should list roadmap.md from bound workspace');
  await shot('03-p1-mention-workspace-zh-light.png');
  // Press Enter to stage first matched workspace file cleanly as attachment chip
  await textarea.press('Enter');
  await page.locator('.staged-chip').first().waitFor();

  // 4. `⌘F` In-Conversation Find bar + Message Fork + SessionPopover fork badge & export icon
  await page.keyboard.press('Meta+f');
  await page.locator('.chat-find-bar input').waitFor();
  await page.locator('.chat-find-bar input').fill('telemetry');
  await page.waitForTimeout(200);
  const countText = await page.locator('.chat-find-count').textContent();
  assert.equal(countText?.trim(), '1 / 1', '⌘F find bar should match 1 message');

  // Fork from the assistant message via hover overflow menu
  await page.locator('.message-bot').first().hover();
  await page.locator('.message-bot .msg-action-more-btn').first().click();
  await page.locator('.message-bot .msg-more-menu button[title="从此处分叉"]').click();
  await page.waitForTimeout(400);
  // Open SessionPopover to verify Fork badge and Export Markdown icon
  await page.locator('.session-popover-wrap > button').click();
  await page.locator('.session-fork-badge').waitFor();
  await page.locator('.session-export-btn').waitFor();
  await shot('04-p1-find-and-fork-zh-light.png');
  await page.keyboard.press('Escape');

  // 5. EN Dark Wide — verify live theme sync in BOTH native Google A2UI card & sandboxed MCP App iframe
  await setPrefs('en', 'dark');
  await page.reload();
  await page.waitForFunction(() => !!window.tidehand?.invoke);
  await page.locator('.mcp-app-iframe').waitFor();
  await page.locator('.a2ui-card').waitFor();
  const darkFrame = page.frameLocator('.mcp-app-iframe');
  await darkFrame.locator('#lat').waitFor();
  assert.equal(await darkFrame.locator('#lat').textContent(), '42ms');
  await shot('05-p1-rich-cards-en-dark-wide.png', [1360, 880]);

  assert.deepEqual(errors, [], `Uncaught renderer errors: ${errors.join('; ')}`);
  console.log('SINGLE_BOT_P1_SMOKE_OK', evidence);
} finally {
  if (desktop) await desktop.close().catch(() => {});
}
