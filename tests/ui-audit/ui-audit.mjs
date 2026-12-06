#!/usr/bin/env node
/**
 * Lightweight Vite + Playwright Chromium visual, layout, and i18n audit for the
 * TideHand desktop renderer. Runs without building Electron so layout regressions,
 * horizontal overflow, missing i18n keys, and runtime console errors are caught fast.
 *
 * Usage:
 *   node tests/ui-audit/ui-audit.mjs
 *   node tests/ui-audit/ui-audit.mjs --screenshots-dir /tmp/tidehand-ui-audit
 */

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');

const RAW_I18N_KEY_RE =
  /\b(?:desktop|common|errors|inbox|attention|domain|presets|schedule|format|onboarding)\.[a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+\b/;

const ROUTE_READY = {
  '#/bots/bot-1': { selector: '[role="textbox"]', text: 'Release Assistant' },
  '#/flows/flow-1': { text: 'Collect status' },
  '#/inbox': { selector: '.uinbox-title-group' },
  '#/settings/general': { selector: '.settings-nav' },
  '#/settings/appearance': { selector: '.appearance-settings' },
};

function parseArgs(argv) {
  let screenshotDir;
  for (let i = 0; i < argv.length; i += 1) {
    if ((argv[i] === '--screenshots-dir' || argv[i] === '--screenshots') && argv[i + 1]) {
      screenshotDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { screenshotDir };
}

function buildMockBridgeScript() {
  return (cfg) => {
    const preference = {
      version: 1,
      mode: cfg.mode,
      themeId: 'stone',
      accent: 'theme',
      appIcon: 'classic',
      fontSize: 'default',
      density: 'comfortable',
      contrast: 'auto',
      motion: 'reduce',
      interfaceFont: null,
      codeFont: null,
      chatWidth: 'standard',
      sidebarVibrancy: false,
    };

    const appearanceSnapshot = {
      preference,
      themes: [
        {
          id: 'stone',
          name: 'TideHand Stone',
          builtin: true,
          supportedSchemes: ['light', 'dark'],
          preview: {
            light: {
              surface: '#FFFFFF',
              sidebar: '#F5F3F0',
              line: '#E6E2DC',
              quiet: '#F2EFEA',
              text: '#181818',
              action: '#E35A42',
            },
            dark: {
              surface: '#1F1E1D',
              sidebar: '#181716',
              line: '#2E2C29',
              quiet: '#262422',
              text: '#F5F3F0',
              action: '#EE6B54',
            },
          },
        },
      ],
      customThemes: [],
      supportsVibrancy: false,
      fonts: {
        interfaceFonts: ['Geist', 'SF Pro Text', 'Inter'],
        codeFonts: ['SF Mono', 'JetBrains Mono', 'Menlo'],
      },
      system: {
        dark: cfg.mode === 'dark',
        highContrast: false,
        reduceMotion: true,
      },
    };

    const session = {
      id: 'sess-1',
      version: 1,
      botId: cfg.bot.id,
      title: 'Release verification',
      createdAt: cfg.now - 1800_000,
      updatedAt: cfg.now - 30_000,
    };

    const messages = [
      {
        id: 'msg-1',
        version: 1,
        botId: cfg.bot.id,
        sessionId: session.id,
        role: 'user',
        text: 'Summarize the latest test health.',
        createdAt: cfg.now - 60_000,
      },
      {
        id: 'msg-2',
        version: 1,
        botId: cfg.bot.id,
        sessionId: session.id,
        role: 'assistant',
        text: 'All core regression suites are green with zero horizontal overflow.',
        createdAt: cfg.now - 45_000,
      },
    ];

    const inboxSnapshot = {
      generatedAt: cfg.now,
      items: [
        {
          id: 'inbox-decide-1',
          kind: 'attention_approval',
          group: 'decide',
          priority: 100,
          title: 'Approve test fixture write',
          summary: 'Write diagnostic snapshot to workspace.',
          createdAt: cfg.now - 20_000,
          entity: { kind: 'bot', id: cfg.bot.id, name: cfg.bot.name, sessionId: session.id },
          batchActions: [],
          payload: {
            attention: {
              id: 'att-1',
              version: 1,
              runId: 'run-1',
              object: { kind: 'bot', id: cfg.bot.id },
              kind: 'approval',
              status: 'pending',
              summary: 'Write diagnostic snapshot to workspace.',
              createdAt: cfg.now - 20_000,
              details: { toolName: 'write_file' },
            },
          },
        },
        {
          id: 'inbox-suggest-1',
          kind: 'proactive_feedback',
          group: 'suggest',
          priority: 10,
          title: 'Compact nightly summary',
          summary: 'Group nightly logs into a single morning report.',
          createdAt: cfg.now - 90_000,
          entity: { kind: 'bot', id: cfg.bot.id, name: cfg.bot.name },
          batchActions: ['dismiss'],
          payload: {
            suggestionId: 'sug-1',
            botId: cfg.bot.id,
            kind: 'proactive_feedback',
            body: 'Group nightly logs into a single morning report.',
          },
        },
      ],
      unreadConversations: [],
      resolved: [],
      counts: {
        decide: 1,
        fix: 0,
        suggest: 1,
        actionable: 1,
        totalPending: 2,
        unread: 0,
      },
    };

    const handlers = {
      'settings.get': () => ({
        language: cfg.language,
        behavior: { remoteChatContentEnabled: false },
        sidebarPins: [],
        shortcuts: {},
      }),
      'settings.overview': () => ({
        language: cfg.language,
        workspaceDir: '/tmp/tidehand-audit-workspace',
        appVersion: '0.1.1',
        connections: [],
        mcpServers: [],
        channels: [],
        skillsCount: 0,
      }),
      'settings.setLanguage': () => ({ ok: true }),
      'appearance.get': () => appearanceSnapshot,
      'appearance.update': () => appearanceSnapshot,
      'appearance.listFonts': () => appearanceSnapshot.fonts,
      'appearance.getAppIconCatalog': () => ({
        selectedId: 'classic',
        canSwitch: false,
        icons: [{ id: 'classic', label: 'Classic Charcoal' }],
      }),
      'desktop.platformCapabilities': () => ({ windowChrome: 'traffic_lights', platform: 'darwin' }),
      'diagnostics.getState': () => ({
        telemetry: { enabled: false, noticeDismissed: true, asked: true },
        logging: { level: 'info' },
      }),
      'remoteClients.getState': () => ({ activeHostId: 'local', hosts: [] }),
      'bots.list': () => [cfg.bot],
      'bots.get': () => cfg.bot,
      'botGroups.list': () => [],
      'flowGroups.list': () => [],
      'groupChats.list': () => [],
      'sidebarPrefs.get': () => ({ sortMode: 'recent', collapsedGroupIds: [], pins: [], itemOrder: [] }),
      'flows.list': () => [cfg.flow],
      'flows.get': () => cfg.flow,
      'flows.history': () => [],
      'flows.listVersions': () => [],
      'tools.list': () => [],
      'grants.list': () => [],
      'computer.listOptOuts': () => [],
      'skills.listExecutor': () => ({ skills: [], optOutIds: [] }),
      'attention.list': () => [],
      'attention.sessionApprovals': () => ({ scopes: [] }),
      'inbox.snapshot': () => inboxSnapshot,
      'runs.list': () => [],
      'schedules.list': () => [],
      'models.list': () => ({ connections: [], routes: {}, defaultSelection: undefined }),
      'models.catalog': () => ({ providers: [] }),
      'models.runtimes.status': () => ({ runtimes: [] }),
      'onboarding.readiness': () => ({
        ready: true,
        hasConfiguredModel: true,
        candidates: [],
        detectedLocalReadyCount: 0,
        localImportCount: 0,
        localImportSources: [],
      }),
      'conversations.list': () => [session],
      'conversations.page': () => ({ items: messages, nextBeforeSeq: undefined }),
      'turnChanges.list': () => [],
      'controlActions.list': () => [],
      'botTasks.list': () => [],
      'runs.steerCapability': () => ({ mode: 'queue-only' }),
      'dictation.getState': () => ({
        config: { enabled: false },
        status: 'idle',
        available: false,
      }),
      'conversations.context': () => ({
        usedTokens: 12_000,
        windowTokens: 128_000,
        estimated: true,
        messageCount: 2,
        categories: { system: 4_000, memory: 1_000, tools: 2_000, skills: 1_000, messages: 4_000 },
      }),
      'skills.list': () => [],
      'mcp.list': () => [],
      'channels.list': () => [],
      'workspace.listFolders': () => ({ folders: [] }),
      'voice.getState': () => ({ sttAvailable: false, ttsAvailable: false }),
      'updates.getState': () => ({ status: 'idle', currentVersion: '0.1.1' }),
      'proactive.getConfig': () => ({ enabled: false }),
      'webhooks.list': () => [],
    };

    try {
      window.localStorage.setItem('tidehand.preferences', JSON.stringify({ language: cfg.language, theme: cfg.mode }));
    } catch {
      // Ignore storage restrictions.
    }

    const listeners = new Set();
    window.tidehand = {
      setPresentation() {},
      getAppearanceBootstrap() {
        return {
          preference,
          customThemes: [],
          system: appearanceSnapshot.system,
        };
      },
      async invoke(action, input) {
        const fn = handlers[action];
        if (fn) {
          return { ok: true, value: fn(input) };
        }
        if (action.endsWith('.list') || action.endsWith('.listOptOuts') || action.endsWith('.history')) {
          return { ok: true, value: [] };
        }
        return { ok: true, value: {} };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  };
}

const SCENARIOS = [
  {
    name: 'desktop-light-en',
    viewport: { width: 1280, height: 800 },
    language: 'en',
    mode: 'light',
    expectedTitle: 'TideHand',
    routes: ['#/bots/bot-1', '#/flows/flow-1', '#/inbox', '#/settings/general', '#/settings/appearance'],
  },
  {
    name: 'desktop-dark-zh',
    viewport: { width: 1280, height: 800 },
    language: 'zh-CN',
    mode: 'dark',
    expectedTitle: '搭把手',
    routes: ['#/bots/bot-1', '#/inbox', '#/settings/general'],
  },
  {
    name: 'compact-light-en',
    viewport: { width: 720, height: 800 },
    language: 'en',
    mode: 'light',
    expectedTitle: 'TideHand',
    routes: ['#/bots/bot-1', '#/inbox', '#/settings/general'],
  },
];

async function runAudit() {
  const { screenshotDir } = parseArgs(process.argv.slice(2));
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
  }

  const server = await createServer({
    root: REPO_ROOT,
    configFile: resolve(REPO_ROOT, 'vite.renderer.config.mts'),
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      strictPort: false,
    },
  });

  await server.listen();
  const address = server.httpServer?.address();
  assert(address && typeof address === 'object', 'Vite dev server did not expose a numeric TCP port');
  const baseUrl = `http://127.0.0.1:${address.port}/`;

  const browser = await chromium.launch({ headless: true });
  const failures = [];
  let checksPassed = 0;

  try {
    for (const scenario of SCENARIOS) {
      const context = await browser.newContext({
        viewport: scenario.viewport,
        colorScheme: scenario.mode,
      });

      const initFn = buildMockBridgeScript();
      await context.addInitScript(initFn, {
        language: scenario.language,
        mode: scenario.mode,
        now: Date.now(),
        bot: {
          id: 'bot-1',
          version: 1,
          name: 'Release Assistant',
          role: 'Helps review changes and verify release readiness.',
          permissionPolicy: 'workspace_auto',
          archived: false,
          createdAt: Date.now() - 3600_000,
          updatedAt: Date.now() - 60_000,
        },
        flow: {
          id: 'flow-1',
          version: 1,
          name: 'Nightly Regression Check',
          goal: 'Run automated build and verification checks.',
          archived: false,
          createdAt: Date.now() - 7200_000,
          updatedAt: Date.now() - 120_000,
          inputFields: [],
          edges: [],
          steps: [
            {
              id: 'step-1',
              title: 'Collect status',
              kind: 'model',
              prompt: 'Summarize recent test runs.',
            },
          ],
        },
      });

      const page = await context.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });

      await page.goto(`${baseUrl}${scenario.routes[0]}`, { waitUntil: 'networkidle' });
      try {
        await page.waitForSelector('#root > *', { timeout: 15_000 });
      } catch (err) {
        throw new Error(
          `${scenario.name}: renderer failed to mount (${err instanceof Error ? err.message : String(err)}). ` +
            `pageErrors=[${pageErrors.join(' | ')}] consoleErrors=[${consoleErrors.join(' | ')}]`,
        );
      }

      for (const route of scenario.routes) {
        await page.evaluate((nextHash) => {
          window.location.hash = nextHash;
        }, route);
        const readiness = ROUTE_READY[route] ?? {};
        await page.waitForFunction(
          ({ expectedLang, expectedHash, selector, text }) => {
            if (window.location.hash !== expectedHash) return false;
            if (document.documentElement.lang !== expectedLang) return false;
            if (selector && !document.querySelector(selector)) return false;
            if (text && !(document.body.textContent ?? '').includes(text)) return false;
            return (document.body.textContent ?? '').trim().length > 0;
          },
          {
            expectedLang: scenario.language,
            expectedHash: route,
            selector: readiness.selector ?? null,
            text: readiness.text ?? null,
          },
          { timeout: 10_000 },
        );
        // Allow Solid effects & micro-animations to settle on the target route.
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );

        const metrics = await page.evaluate(() => {
          const docEl = document.documentElement;
          const toggle = document.querySelector('.workspace-sidebar-toggle');
          const toggleRect = toggle ? toggle.getBoundingClientRect() : null;
          return {
            title: document.title,
            lang: docEl.lang,
            theme: docEl.dataset.theme ?? docEl.getAttribute('data-theme'),
            innerWidth: window.innerWidth,
            scrollWidth: docEl.scrollWidth,
            textSample: document.body.textContent ?? '',
            toggleRect: toggleRect
              ? {
                  left: toggleRect.left,
                  top: toggleRect.top,
                  width: toggleRect.width,
                  height: toggleRect.height,
                  transform: getComputedStyle(toggle).transform,
                }
              : null,
          };
        });

        const label = `${scenario.name} ${route}`;
        if (metrics.title !== scenario.expectedTitle) {
          failures.push(`${label}: expected title "${scenario.expectedTitle}", got "${metrics.title}"`);
        }
        if (metrics.lang !== scenario.language) {
          failures.push(`${label}: expected lang "${scenario.language}", got "${metrics.lang}"`);
        }
        if (metrics.theme !== scenario.mode) {
          failures.push(`${label}: expected data-theme "${scenario.mode}", got "${metrics.theme}"`);
        }
        if (metrics.scrollWidth > metrics.innerWidth + 1) {
          failures.push(`${label}: horizontal overflow detected (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`);
        }
        const leakedKey = metrics.textSample.match(RAW_I18N_KEY_RE);
        if (leakedKey) {
          failures.push(`${label}: untranslated i18n key visible in DOM: ${leakedKey[0]}`);
        }
        if (metrics.toggleRect && metrics.toggleRect.width > 0) {
          if (metrics.toggleRect.transform !== 'none') {
            failures.push(`${label}: sidebar toggle must not use CSS transform (${metrics.toggleRect.transform})`);
          }
          if (
            metrics.toggleRect.left < 0 ||
            metrics.toggleRect.top < 0 ||
            metrics.toggleRect.left + metrics.toggleRect.width > metrics.innerWidth + 1
          ) {
            failures.push(`${label}: sidebar toggle escaped viewport (${JSON.stringify(metrics.toggleRect)})`);
          }
        }

        // Exercise actual sidebar collapse & re-expand interaction on primary desktop BOT view.
        if (route === '#/bots/bot-1' && scenario.viewport.width >= 1000 && metrics.toggleRect) {
          const beforeLeft = metrics.toggleRect.left;
          await page.locator('.workspace-sidebar-toggle').click();
          await page.waitForFunction(
            (prevLeft) => {
              const el = document.querySelector('.workspace-sidebar-toggle');
              return Boolean(el && Math.abs(el.getBoundingClientRect().left - prevLeft) > 40);
            },
            beforeLeft,
            { timeout: 5_000 },
          );
          const collapsedToggle = await page.evaluate(() => {
            const el = document.querySelector('.workspace-sidebar-toggle');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
              left: r.left,
              top: r.top,
              width: r.width,
              height: r.height,
              transform: getComputedStyle(el).transform,
            };
          });
          if (collapsedToggle?.transform !== 'none') {
            failures.push(`${label}: collapsed sidebar toggle used CSS transform (${JSON.stringify(collapsedToggle)})`);
          } else if (
            collapsedToggle.left < 0 ||
            collapsedToggle.top < 0 ||
            collapsedToggle.left + collapsedToggle.width > scenario.viewport.width + 1
          ) {
            failures.push(`${label}: collapsed sidebar toggle escaped viewport (${JSON.stringify(collapsedToggle)})`);
          }
          // Restore expanded state for subsequent routes.
          await page.locator('.workspace-sidebar-toggle').click();
          await page.waitForFunction(
            (prevLeft) => {
              const el = document.querySelector('.workspace-sidebar-toggle');
              return Boolean(el && Math.abs(el.getBoundingClientRect().left - prevLeft) < 10);
            },
            beforeLeft,
            { timeout: 5_000 },
          );
        }

        // Verify focused rich composer suppresses inner :focus-visible outline (outer dock halo handles focus).
        if (route === '#/bots/bot-1') {
          const editor = page.locator('.rich-composer-editor').first();
          if ((await editor.count()) === 0) {
            failures.push(`${label}: expected .rich-composer-editor to be present on primary BOT view`);
          } else {
            await editor.click();
            const outlineStyle = await editor.evaluate((el) => getComputedStyle(el).outlineStyle);
            if (outlineStyle !== 'none') {
              failures.push(`${label}: focused .rich-composer-editor must not show inner outline (${outlineStyle})`);
            }
          }
        }

        // Verify narrow-screen settings navigation preserves its 2-column CSS Grid layout.
        if (route === '#/settings/general' && scenario.viewport.width <= 900) {
          const navDisplay = await page.evaluate(() => {
            const nav = document.querySelector('.settings-nav');
            return nav ? getComputedStyle(nav).display : null;
          });
          if (navDisplay !== 'grid') {
            failures.push(`${label}: narrow .settings-nav expected display "grid", got "${navDisplay}"`);
          }
        }

        if (screenshotDir) {
          const safeRoute = route.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '');
          await page.screenshot({
            path: resolve(screenshotDir, `${scenario.name}__${safeRoute}.png`),
            fullPage: false,
          });
        }

        checksPassed += 1;
      }

      if (pageErrors.length > 0) {
        failures.push(`${scenario.name}: pageerror(s): ${pageErrors.join(' | ')}`);
      }
      if (consoleErrors.length > 0) {
        failures.push(`${scenario.name}: console.error(s): ${consoleErrors.join(' | ')}`);
      }

      await context.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  if (failures.length > 0) {
    console.error(`UI audit failed (${failures.length} issue(s)):`);
    for (const item of failures) {
      console.error(`  - ${item}`);
    }
    process.exit(1);
  }

  console.log(`OK ui-audit: ${checksPassed} viewport/route checks passed with 0 layout/i18n/console errors.`);
}

await runAudit();
