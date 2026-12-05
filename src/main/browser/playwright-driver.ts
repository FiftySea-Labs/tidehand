import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { HostError, type Data } from '../../shared/host';
import { id } from '../domains/common';
import {
  describeBrowserActionError,
  ensureBackgroundFocusEmulation,
  normalizeBrowserKey,
  waitTwoAnimationFrames,
} from './background-input';
import type { NormalizedImportCookie } from './cookie-import';
import type { BrowserLaneManager } from './lanes';
import { buildChromeSpoofUserAgent } from './profiles';
import {
  classifyBrowserEvaluateSensitivity,
  classifyElementSensitivity,
  detectPageSignals,
  inspectNavigationUrl,
  parseBrowserElementRef,
  ScriptedDocumentGuard,
  SecretTaintTracker,
  type ElementSensitivityProbe,
} from './safety';
import { runSandboxedBrowserScript } from './script-runner';
import type {
  BrowserActAction,
  BrowserInspection,
  BrowserRunContext,
  BrowserWindowController,
  ResolvedBrowserProfile,
} from './types';

const ACTION_TIMEOUT_MS = 10_000;
const NAV_TIMEOUT_MS = 20_000;
const IDLE_FALLBACK_TIMEOUT_MS = 10 * 60_000;
const MAX_SNAPSHOT_CHARS = 20_000;
const MAX_CONSOLE_ENTRIES = 50;
const MAX_NETWORK_ENTRIES = 50;
const MAX_EVAL_RESULT_CHARS = 32_000;
const MAX_CONCURRENT_DOWNLOADS = 4;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const MAX_RECENT_DOWNLOADS = 20;

interface ConsoleLogItem {
  ts: number;
  type: string;
  text: string;
}

interface NetworkLogItem {
  ts: number;
  method: string;
  url: string;
  status?: number;
  failed?: boolean;
  failureText?: string;
}

interface DialogRecord {
  ts: number;
  type: string;
  message: string;
  handled: 'accepted' | 'dismissed';
}

interface DownloadRecord {
  ts: number;
  name: string;
  url: string;
  path?: string;
  bytes?: number;
  status: 'saved' | 'cancelled' | 'failed';
  reason?: string;
}

interface ProfileRuntimeSession {
  profile: ResolvedBrowserProfile;
  browser?: Browser;
  context: BrowserContext;
  pagesById: Map<string, Page>;
  idByPage: WeakMap<Page, string>;
  activeTabId?: string;
  snapshotRevision: number;
  consoleByTab: Map<string, ConsoleLogItem[]>;
  networkByTab: Map<string, NetworkLogItem[]>;
  recentDialogs: DialogRecord[];
  recentDownloads: DownloadRecord[];
  activeDownloads: number;
  nextDialogPolicy?: { accept: boolean; promptText?: string };
  idleTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

export function chromiumBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  }
  if (platform === 'win32') {
    const pf = env.PROGRAMFILES ?? 'C:\\Program Files';
    const pf86 = env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ];
}

export function detectLocalChromiumBinary(): string | null {
  for (const candidate of chromiumBinaryCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  const pwCache =
    process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
      : process.platform === 'win32'
        ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
        : join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pwCache)) {
    try {
      const dirs = readdirSync(pwCache)
        .filter((name) => name.startsWith('chromium-'))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const candidates =
          process.platform === 'darwin'
            ? [
                join(
                  pwCache,
                  dir,
                  'chrome-mac-arm64',
                  'Google Chrome for Testing.app',
                  'Contents',
                  'MacOS',
                  'Google Chrome for Testing',
                ),
                join(pwCache, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
              ]
            : process.platform === 'win32'
              ? [join(pwCache, dir, 'chrome-win', 'chrome.exe')]
              : [join(pwCache, dir, 'chrome-linux', 'chrome')];
        for (const bin of candidates) {
          if (existsSync(bin)) return bin;
        }
      }
    } catch {
      // Ignore unreadable Playwright cache.
    }
  }
  return null;
}

async function loadPlaywrightChromium() {
  const mod = await import('playwright-core');
  const chromium =
    mod.chromium ?? (mod as unknown as { default?: { chromium?: typeof mod.chromium } }).default?.chromium;
  if (!chromium) throw new HostError('BROWSER_START_FAILED', { reason: 'playwright-core chromium export missing' });
  return chromium;
}

function rewriteRefsWithRevision(yaml: string, revision: number): string {
  return yaml.replace(/\[ref=(e\d+)\]/g, `[ref=r${revision}:$1]`);
}

function toPlaywrightAriaRef(rawRef: string, currentRevision: number): string {
  const parsed = parseBrowserElementRef(rawRef);
  if (!parsed) throw new HostError('BROWSER_REF_INVALID', { ref: rawRef });
  if (parsed.revision !== currentRevision) {
    throw new HostError('BROWSER_STALE_REF', { ref: rawRef, currentRevision });
  }
  return `e${parsed.index}`;
}

export function createPlaywrightBrowserDriver(options: {
  profileRoot: string;
  lanes: BrowserLaneManager;
  electronController: BrowserWindowController | null;
  getSettings: () => { enabled: boolean; headless: boolean; allowLocalhost: boolean; allowedDomains: string[] };
  onActivity?: (profileKey: string) => void;
}) {
  const sessions = new Map<string, ProfileRuntimeSession>();
  const opening = new Map<string, Promise<ProfileRuntimeSession>>();
  const focusEmulatedPages = new WeakSet<object>();
  const taint = new SecretTaintTracker();
  const scriptedGuard = new ScriptedDocumentGuard();
  const navGenerationByTab = new Map<string, number>();
  let lastRevision = 0;

  function bumpNavGeneration(tabId: string): number {
    const next = (navGenerationByTab.get(tabId) ?? 0) + 1;
    navGenerationByTab.set(tabId, next);
    scriptedGuard.clear(tabId);
    return next;
  }

  function currentNavGeneration(tabId: string): number {
    return navGenerationByTab.get(tabId) ?? 0;
  }

  /**
   * Pure string JS expression evaluated in Chromium to probe genuinely visible
   * password or payment form controls. Passing a string instead of a TS callback
   * guarantees transpilers such as `tsx`/esbuild never inject runtime helpers
   * (like `__name(...)`) that throw `ReferenceError` in the browser context.
   */
  const PROBE_VISIBLE_SENSITIVE_FORMS_EXPR = `(() => {
    var isVisibleNode = function (el, doc) {
      if (!el) return false;
      if (el.disabled) return false;
      if (el.closest && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      var win = doc.defaultView || window;
      var cur = el;
      while (cur && cur.nodeType === 1) {
        var st = win.getComputedStyle(cur);
        if (
          st.display === 'none' ||
          st.visibility === 'hidden' ||
          st.visibility === 'collapse' ||
          parseFloat(st.opacity || '1') <= 0
        ) {
          return false;
        }
        if (
          cur !== el &&
          (st.overflow === 'hidden' || st.overflow === 'clip' || st.overflowX === 'hidden' || st.overflowY === 'hidden')
        ) {
          var curRect = cur.getBoundingClientRect();
          if (curRect.width <= 1 || curRect.height <= 1) return false;
        }
        cur = cur.parentElement;
      }
      var rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return false;
      var docRight = rect.right + (win.scrollX || 0);
      var docBottom = rect.bottom + (win.scrollY || 0);
      if (docRight <= 0 || docBottom <= 0) return false;
      return true;
    };

    var docs = [document];
    var frames = document.querySelectorAll('iframe');
    for (var f = 0; f < frames.length; f++) {
      var frame = frames[f];
      if (!isVisibleNode(frame, document)) continue;
      try {
        if (frame.contentDocument) docs.push(frame.contentDocument);
      } catch (e) {
        // Cross-origin iframe; handled via hosted payment iframe src check below.
      }
    }

    var hasVisiblePasswordInput = false;
    var hasVisiblePaymentInput = false;
    var paymentNameRe = /\\b(?:card[-_]?number|credit[-_]?card|cvv|cvc|security[-_]?code|pan)\\b/i;
    var paymentIframeRe = /(?:js\\.stripe\\.com|checkout\\.stripe\\.com|paypal\\.com\\/checkout|checkout\\.adyen\\.com|pay\\.google\\.com|checkout\\.alipay\\.com)/i;

    for (var d = 0; d < docs.length; d++) {
      var doc = docs[d];
      if (!hasVisiblePasswordInput) {
        var pwds = doc.querySelectorAll('input[type="password"]');
        for (var p = 0; p < pwds.length; p++) {
          if (isVisibleNode(pwds[p], doc)) {
            hasVisiblePasswordInput = true;
            break;
          }
        }
      }
      if (!hasVisiblePaymentInput) {
        var inputs = doc.querySelectorAll('input');
        for (var i = 0; i < inputs.length; i++) {
          var input = inputs[i];
          var ac = (input.getAttribute('autocomplete') || '').toLowerCase();
          var nameOrId = (input.getAttribute('name') || '') + ' ' + (input.getAttribute('id') || '');
          if ((ac.indexOf('cc-') === 0 || paymentNameRe.test(nameOrId)) && isVisibleNode(input, doc)) {
            hasVisiblePaymentInput = true;
            break;
          }
        }
      }
      if (!hasVisiblePaymentInput) {
        var iframes = doc.querySelectorAll('iframe[src]');
        for (var k = 0; k < iframes.length; k++) {
          var iframe = iframes[k];
          var src = iframe.getAttribute('src') || '';
          if (paymentIframeRe.test(src) && isVisibleNode(iframe, doc)) {
            hasVisiblePaymentInput = true;
            break;
          }
        }
      }
    }
    return {
      hasVisiblePasswordInput: hasVisiblePasswordInput,
      hasVisiblePaymentInput: hasVisiblePaymentInput,
    };
  })()`;

  /**
   * Probes the current page for genuinely visible password or payment form controls
   * (excluding hidden, inert, aria-hidden, zero-opacity, or offscreen SPA modals)
   * so neither login-wall detection nor payment-page guardrails fire on dormant DOM nodes.
   */
  async function probeVisibleSensitiveForms(page: Page): Promise<{
    hasVisiblePasswordInput: boolean;
    hasVisiblePaymentInput: boolean;
  }> {
    return page
      .evaluate<{ hasVisiblePasswordInput: boolean; hasVisiblePaymentInput: boolean }>(
        PROBE_VISIBLE_SENSITIVE_FORMS_EXPR,
      )
      .catch(() => ({ hasVisiblePasswordInput: false, hasVisiblePaymentInput: false }));
  }

  function effectiveAllowlist(profile: ResolvedBrowserProfile): string[] {
    const globalList = options.getSettings().allowedDomains;
    if (profile.allowedDomains.length > 0) return profile.allowedDomains;
    return globalList;
  }

  function touchSession(sess: ProfileRuntimeSession) {
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    if (!options.electronController) {
      sess.idleTimer = setTimeout(() => {
        void closeProfileSession(sess.profile.key);
      }, IDLE_FALLBACK_TIMEOUT_MS);
      sess.idleTimer.unref();
    }
    options.onActivity?.(sess.profile.key);
  }

  function trackPage(sess: ProfileRuntimeSession, page: Page): string {
    const existing = sess.idByPage.get(page);
    if (existing) return existing;
    const tabId = `t_${id().slice(0, 8)}`;
    sess.idByPage.set(page, tabId);
    sess.pagesById.set(tabId, page);
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

    const consoleBuf: ConsoleLogItem[] = [];
    const networkBuf: NetworkLogItem[] = [];
    sess.consoleByTab.set(tabId, consoleBuf);
    sess.networkByTab.set(tabId, networkBuf);

    page.on('console', (msg) => {
      consoleBuf.push({ ts: Date.now(), type: msg.type(), text: msg.text().slice(0, 500) });
      if (consoleBuf.length > MAX_CONSOLE_ENTRIES) consoleBuf.shift();
    });
    page.on('pageerror', (err) => {
      consoleBuf.push({ ts: Date.now(), type: 'pageerror', text: String(err?.message ?? err).slice(0, 500) });
      if (consoleBuf.length > MAX_CONSOLE_ENTRIES) consoleBuf.shift();
    });
    page.on('response', (res) => {
      networkBuf.push({
        ts: Date.now(),
        method: res.request().method(),
        url: res.url().slice(0, 300),
        status: res.status(),
        failed: res.status() >= 400,
      });
      if (networkBuf.length > MAX_NETWORK_ENTRIES) networkBuf.shift();
    });
    page.on('requestfailed', (req) => {
      networkBuf.push({
        ts: Date.now(),
        method: req.method(),
        url: req.url().slice(0, 300),
        failed: true,
        failureText: req.failure()?.errorText?.slice(0, 200),
      });
      if (networkBuf.length > MAX_NETWORK_ENTRIES) networkBuf.shift();
    });
    page.on('dialog', (dialog) => {
      const policy = sess.nextDialogPolicy;
      sess.nextDialogPolicy = undefined;
      const handled: 'accepted' | 'dismissed' = policy?.accept ? 'accepted' : 'dismissed';
      sess.recentDialogs.push({
        ts: Date.now(),
        type: dialog.type(),
        message: dialog.message().slice(0, 400),
        handled,
      });
      if (sess.recentDialogs.length > 20) sess.recentDialogs.shift();
      if (policy?.accept) {
        void dialog.accept(policy.promptText).catch(() => {});
      } else {
        void dialog.dismiss().catch(() => {});
      }
    });
    page.on('download', (download) => {
      const suggested =
        basename(download.suggestedFilename() || `download-${id().slice(0, 8)}`).replace(/[^a-zA-Z0-9._-]/g, '_') ||
        `download-${id().slice(0, 8)}`;
      const url = download.url().slice(0, 300);
      if (sess.activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
        void download.cancel().catch(() => {});
        sess.recentDownloads.push({
          ts: Date.now(),
          name: suggested,
          url,
          status: 'cancelled',
          reason: 'MAX_CONCURRENT_DOWNLOADS',
        });
        if (sess.recentDownloads.length > MAX_RECENT_DOWNLOADS) sess.recentDownloads.shift();
        return;
      }
      sess.activeDownloads++;
      void (async () => {
        try {
          const outDir = join(options.profileRoot, 'browser-downloads');
          mkdirSync(outDir, { recursive: true, mode: 0o700 });
          const targetPath = join(outDir, `${id().slice(0, 8)}-${suggested}`);
          await download.saveAs(targetPath);
          const size = statSync(targetPath).size;
          if (size > MAX_DOWNLOAD_BYTES) {
            try {
              unlinkSync(targetPath);
            } catch {
              /* ignore */
            }
            sess.recentDownloads.push({
              ts: Date.now(),
              name: suggested,
              url,
              bytes: size,
              status: 'cancelled',
              reason: 'DOWNLOAD_TOO_LARGE',
            });
          } else {
            sess.recentDownloads.push({
              ts: Date.now(),
              name: suggested,
              url,
              path: targetPath,
              bytes: size,
              status: 'saved',
            });
          }
        } catch (err) {
          sess.recentDownloads.push({
            ts: Date.now(),
            name: suggested,
            url,
            status: 'failed',
            reason: err instanceof Error ? err.message.slice(0, 160) : 'DOWNLOAD_FAILED',
          });
        } finally {
          sess.activeDownloads = Math.max(0, sess.activeDownloads - 1);
          if (sess.recentDownloads.length > MAX_RECENT_DOWNLOADS) sess.recentDownloads.shift();
        }
      })();
    });
    navGenerationByTab.set(tabId, 0);
    // Advance document generation strictly on genuine new-document loads (`domcontentloaded`),
    // never on `framenavigated`, so same-document `location.hash` or `history.pushState`
    // mutations cannot clear `ScriptedDocumentGuard` while injected JS listeners remain alive.
    page.on('domcontentloaded', () => {
      bumpNavGeneration(tabId);
    });
    page.on('close', () => {
      sess.pagesById.delete(tabId);
      sess.consoleByTab.delete(tabId);
      sess.networkByTab.delete(tabId);
      taint.clear(tabId);
      scriptedGuard.clear(tabId);
      navGenerationByTab.delete(tabId);
      if (sess.activeTabId === tabId) {
        sess.activeTabId = [...sess.pagesById.keys()].at(-1);
      }
    });
    return tabId;
  }

  async function ensureSession(profile: ResolvedBrowserProfile): Promise<ProfileRuntimeSession> {
    if (!options.getSettings().enabled) throw new HostError('BROWSER_DISABLED');
    const existing = sessions.get(profile.key);
    if (existing && !existing.closed) {
      touchSession(existing);
      return existing;
    }
    const inflight = opening.get(profile.key);
    if (inflight) return inflight;

    const promise = (async (): Promise<ProfileRuntimeSession> => {
      const chromium = await loadPlaywrightChromium();
      let browser: Browser | undefined;
      let context: BrowserContext;

      if (options.electronController) {
        const wsUrl = await options.electronController.getCdpEndpoint(profile);
        browser = await chromium.connectOverCDP(wsUrl);
        const ctx = browser.contexts()[0];
        if (!ctx)
          throw new HostError('BROWSER_START_FAILED', { reason: 'No Electron browser context exposed by CDP relay.' });
        context = ctx;
      } else {
        const binary = detectLocalChromiumBinary();
        const userDataDir = join(
          options.profileRoot,
          profile.persistent ? 'browser-profiles' : 'browser-ephemeral',
          profile.partition.replace(/[^a-zA-Z0-9._-]/g, '_'),
        );
        mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
        context = await chromium.launchPersistentContext(userDataDir, {
          headless: options.getSettings().headless,
          viewport: { width: 1280, height: 800 },
          userAgent: buildChromeSpoofUserAgent(),
          ...(binary ? { executablePath: binary } : {}),
          ...(profile.proxyUrl ? { proxy: { server: profile.proxyUrl } } : {}),
          args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-blink-features=AutomationControlled',
            '--disable-dev-shm-usage',
          ],
        });
      }

      const sess: ProfileRuntimeSession = {
        profile,
        browser,
        context,
        pagesById: new Map(),
        idByPage: new WeakMap(),
        snapshotRevision: 0,
        consoleByTab: new Map(),
        networkByTab: new Map(),
        recentDialogs: [],
        recentDownloads: [],
        activeDownloads: 0,
        closed: false,
      };

      const markClosed = () => {
        sess.closed = true;
        if (sess.idleTimer) clearTimeout(sess.idleTimer);
        if (sessions.get(profile.key) === sess) sessions.delete(profile.key);
      };
      context.on('close', markClosed);
      browser?.on('disconnected', markClosed);
      context.on('page', (p) => {
        const tid = trackPage(sess, p);
        sess.activeTabId = tid;
      });

      const livePages = context.pages().filter((p) => !p.isClosed());
      const firstPage = livePages[0] ?? (await context.newPage());
      for (const p of context.pages()) {
        if (!p.isClosed()) trackPage(sess, p);
      }
      sess.activeTabId = trackPage(sess, firstPage);

      sessions.set(profile.key, sess);
      touchSession(sess);
      return sess;
    })();

    opening.set(profile.key, promise);
    try {
      return await promise;
    } finally {
      if (opening.get(profile.key) === promise) opening.delete(profile.key);
    }
  }

  async function resolvePage(
    sess: ProfileRuntimeSession,
    requestedTabId?: string,
  ): Promise<{ tabId: string; page: Page }> {
    if (requestedTabId) {
      const target = sess.pagesById.get(requestedTabId);
      if (target && !target.isClosed()) {
        sess.activeTabId = requestedTabId;
        return { tabId: requestedTabId, page: target };
      }
      throw new HostError('BROWSER_TAB_NOT_FOUND', { tabId: requestedTabId });
    }
    if (sess.activeTabId) {
      const active = sess.pagesById.get(sess.activeTabId);
      if (active && !active.isClosed()) return { tabId: sess.activeTabId, page: active };
    }
    const open = sess.context.pages().filter((p) => !p.isClosed());
    const page = open.at(-1) ?? (await sess.context.newPage());
    const tabId = trackPage(sess, page);
    sess.activeTabId = tabId;
    return { tabId, page };
  }

  async function resolveLocator(
    sess: ProfileRuntimeSession,
    page: Page,
    input: Data,
  ): Promise<{ locator: Locator; displayTarget: string }> {
    const rawRef = typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim() : undefined;
    if (rawRef) {
      const ariaId = toPlaywrightAriaRef(rawRef, sess.snapshotRevision);
      const ariaLocator = page.locator(`aria-ref=${ariaId}`);
      if ((await ariaLocator.count().catch(() => 0)) > 0) {
        return { locator: ariaLocator.first(), displayTarget: rawRef };
      }
      const attrLocator = page.locator(`[data-tidehand-ref="${rawRef}"]`);
      if ((await attrLocator.count().catch(() => 0)) > 0) {
        return { locator: attrLocator.first(), displayTarget: rawRef };
      }
      throw new HostError('BROWSER_ELEMENT_NOT_FOUND', { ref: rawRef });
    }
    const selector = typeof input.selector === 'string' && input.selector.trim() ? input.selector.trim() : undefined;
    if (!selector) {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        field: 'ref',
        reason: 'Provide either a snapshot ref (e.g. r1:e3) or a CSS selector.',
      });
    }
    const loc = page.locator(selector).first();
    if ((await loc.count().catch(() => 0)) === 0) {
      throw new HostError('BROWSER_ELEMENT_NOT_FOUND', { selector });
    }
    return { locator: loc, displayTarget: selector };
  }

  async function probeElement(locator: Locator, pageUrl: string): Promise<ElementSensitivityProbe> {
    try {
      const info = await locator.evaluate((el) => {
        const htmlEl = el as HTMLElement & { value?: string };
        return {
          tag: (el.tagName || '').toLowerCase(),
          type: (el.getAttribute('type') || '').toLowerCase(),
          role: (el.getAttribute('role') || '').toLowerCase(),
          autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
          name: el.getAttribute('name') || el.getAttribute('id') || '',
          label: (
            el.getAttribute('aria-label') ||
            htmlEl.innerText ||
            htmlEl.value ||
            el.getAttribute('placeholder') ||
            el.getAttribute('title') ||
            ''
          )
            .trim()
            .slice(0, 120),
          href: el.getAttribute('href') || '',
          hasDownload: el.hasAttribute('download'),
        };
      });
      return { ...info, pageUrl };
    } catch {
      return { pageUrl };
    }
  }

  function bumpRevision(profileKey?: string): number {
    lastRevision++;
    if (profileKey && profileKey !== '*') {
      const sess = sessions.get(profileKey);
      if (sess) sess.snapshotRevision++;
    } else {
      for (const sess of sessions.values()) sess.snapshotRevision++;
    }
    return lastRevision;
  }

  async function inspectSensitivity(toolName: string, input: Data, ctx: BrowserRunContext): Promise<BrowserInspection> {
    const settings = options.getSettings();
    const allowlist = effectiveAllowlist(ctx.profile);

    if (
      toolName === 'browser_open' ||
      toolName === 'browser_navigate' ||
      (toolName === 'browser_tabs' && input.action === 'new' && typeof input.url === 'string')
    ) {
      const rawUrl = String(input.url ?? '');
      const navResult = inspectNavigationUrl(rawUrl, {
        allowedDomains: allowlist,
        allowLocalhost: settings.allowLocalhost,
      });
      return { ...navResult, pageUrl: navResult.url };
    }

    if (toolName === 'browser_upload') {
      const paths = Array.isArray(input.paths) ? input.paths.map((p) => basename(String(p))) : [];
      let pageUrl: string | undefined;
      const existing = sessions.get(ctx.profile.key);
      if (existing) {
        try {
          const { page } = await resolvePage(existing, typeof input.tabId === 'string' ? input.tabId : undefined);
          pageUrl = page.url();
        } catch {
          // Best-effort page URL lookup for approval presentation.
        }
      }
      return {
        sensitive: false,
        requiresApproval: true,
        reason: 'BROWSER_FILE_UPLOAD',
        targetDescription: paths.length > 0 ? `Upload ${paths.join(', ')}` : 'Upload local files',
        ...(pageUrl ? { pageUrl } : {}),
      };
    }

    if (toolName === 'browser_fill_secret') {
      const vaultName = typeof input.vaultName === 'string' ? input.vaultName.trim() : '';
      let pageUrl: string | undefined;
      const existing = sessions.get(ctx.profile.key);
      if (existing) {
        try {
          const { tabId, page } = await resolvePage(
            existing,
            typeof input.tabId === 'string' ? input.tabId : undefined,
          );
          pageUrl = page.url();
          if (scriptedGuard.isScripted(tabId, currentNavGeneration(tabId))) {
            return {
              sensitive: true,
              requiresApproval: false,
              hardBlockCode: 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
              reason: 'BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED',
              pageUrl,
              targetDescription: 'Reload page before injecting a Vault secret after page script evaluation',
            };
          }
        } catch {
          // Best-effort page URL and scripted-document guard check.
        }
      }
      return {
        sensitive: true,
        requiresApproval: true,
        reason: 'VAULT_SECRET_FILL',
        targetDescription: vaultName ? `Vault secret "${vaultName}"` : 'Vault secret',
        ...(pageUrl ? { pageUrl } : {}),
      };
    }

    if (toolName === 'browser_run_script') {
      let pageUrl: string | undefined;
      const existing = sessions.get(ctx.profile.key);
      if (existing) {
        try {
          const { tabId, page } = await resolvePage(
            existing,
            typeof input.tabId === 'string' ? input.tabId : undefined,
          );
          pageUrl = page.url();
          if (taint.isTainted(tabId, pageUrl)) {
            return {
              sensitive: true,
              requiresApproval: false,
              hardBlockCode: 'BROWSER_SECRET_TAINT_BLOCKED',
              reason: 'BROWSER_SECRET_TAINT_BLOCKED',
              pageUrl,
              targetDescription: 'Browser script blocked on password-tainted page',
            };
          }
        } catch {
          // Best-effort page URL lookup.
        }
      }
      return {
        sensitive: false,
        requiresApproval: true,
        reason: 'BROWSER_SCRIPT_REVIEW',
        targetDescription: 'Sandboxed browser script',
        ...(pageUrl ? { pageUrl } : {}),
      };
    }

    if (toolName === 'browser_evaluate') {
      const expr = String(input.expression ?? '');
      let pageContext: { url?: string; hasPasswordInput?: boolean; hasPaymentInput?: boolean; isTainted?: boolean } =
        {};
      const existing = sessions.get(ctx.profile.key);
      if (existing) {
        try {
          const { tabId, page } = await resolvePage(
            existing,
            typeof input.tabId === 'string' ? input.tabId : undefined,
          );
          const url = page.url();
          const isTainted = taint.isTainted(tabId, url);
          if (isTainted) {
            pageContext = { url, isTainted: true };
          } else {
            const domFlags = await probeVisibleSensitiveForms(page);
            pageContext = {
              url,
              isTainted: false,
              hasPasswordInput: domFlags.hasVisiblePasswordInput,
              hasPaymentInput: domFlags.hasVisiblePaymentInput,
            };
          }
        } catch {
          // Fall back to expression-only inspection if the tab is not ready.
        }
      }
      return classifyBrowserEvaluateSensitivity(expr, pageContext);
    }

    const action =
      toolName === 'browser_click'
        ? 'click'
        : toolName === 'browser_type'
          ? 'type'
          : toolName === 'browser_act'
            ? (String(input.action ?? '') as BrowserActAction)
            : undefined;

    if (!action) return { sensitive: false };
    if (action === 'scroll' || action === 'wait' || action === 'hover') {
      return { sensitive: false };
    }

    // Validate ref revision upfront before touching browser state (ensures stale refs fail fast).
    if (typeof input.ref === 'string' && input.ref.trim()) {
      const parsed = parseBrowserElementRef(input.ref);
      if (!parsed) throw new HostError('BROWSER_REF_INVALID', { ref: input.ref });
      const existing = sessions.get(ctx.profile.key);
      const expectedRev = existing?.snapshotRevision ?? 0;
      if (parsed.revision !== expectedRev) {
        throw new HostError('BROWSER_STALE_REF', { ref: input.ref, currentRevision: expectedRev });
      }
    }

    try {
      const sess = await ensureSession(ctx.profile);
      const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
      if (action === 'press' && !input.ref && !input.selector) {
        return { sensitive: false };
      }
      const { locator } = await resolveLocator(sess, page, input);
      const pageUrl = page.url();
      const probe = await probeElement(locator, pageUrl);
      const verdict = classifyElementSensitivity(action, probe);
      if (verdict.reason === 'PASSWORD_FIELD') {
        taint.mark(tabId, pageUrl);
      }
      return { ...verdict, pageUrl };
    } catch (err) {
      if (err instanceof HostError && (err.code === 'BROWSER_STALE_REF' || err.code === 'BROWSER_REF_INVALID')) {
        throw err;
      }
      return { sensitive: false };
    }
  }

  async function executeTool(toolName: string, input: Data, ctx: BrowserRunContext): Promise<Data> {
    if (!options.getSettings().enabled) throw new HostError('BROWSER_DISABLED');

    const mutating =
      toolName === 'browser_open' ||
      toolName === 'browser_navigate' ||
      toolName === 'browser_act' ||
      toolName === 'browser_click' ||
      toolName === 'browser_type' ||
      toolName === 'browser_evaluate' ||
      toolName === 'browser_upload' ||
      toolName === 'browser_fill_secret' ||
      toolName === 'browser_run_script';

    if (mutating) {
      options.lanes.assertNotHeld(ctx.profile.key);
    }

    if (toolName === 'browser_handoff') {
      if (ctx.unattended) {
        throw new HostError('BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED', {
          profileName: ctx.profile.name,
          reason:
            'Unattended Flow or scheduled runs cannot pause for interactive browser takeover. Report to the user to open this browser profile window, sign in, and retry.',
        });
      }
      const reason = (typeof input.reason === 'string' ? input.reason : 'login') as
        | 'login'
        | 'captcha'
        | 'payment'
        | 'other';
      const note =
        typeof input.note === 'string'
          ? input.note.trim()
          : 'Please complete the required action in the browser window.';
      const takeover = options.lanes.setTakeover(ctx.profile.key, true, { by: 'bot', reason, note });
      await options.electronController?.openWindow(ctx.profile, { focus: true, takeover });

      if (ctx.waitForHandoffResume) {
        const currentSess = sessions.get(ctx.profile.key);
        const currentTabId = currentSess?.activeTabId;
        const currentPage = currentTabId ? currentSess.pagesById.get(currentTabId) : undefined;
        const beforeUrl = currentPage && !currentPage.isClosed() ? currentPage.url() : '';
        const beforeTitle = currentPage && !currentPage.isClosed() ? await currentPage.title().catch(() => '') : '';
        if (reason === 'login' && currentTabId && beforeUrl) {
          taint.mark(currentTabId, beforeUrl);
        }

        let outcome: 'resumed' | 'cancelled';
        try {
          outcome = await ctx.waitForHandoffResume({
            reason,
            note,
            url: beforeUrl,
            title: beforeTitle,
            profileName: ctx.profile.name,
          });
        } finally {
          options.lanes.setTakeover(ctx.profile.key, false);
        }

        if (outcome === 'cancelled') {
          throw new HostError('BROWSER_HANDOFF_CANCELLED', {
            profileName: ctx.profile.name,
            reason,
          });
        }

        const rev = bumpRevision(ctx.profile.key);
        const afterSess = sessions.get(ctx.profile.key);
        const afterTabId = afterSess?.activeTabId;
        const afterPage = afterTabId ? afterSess.pagesById.get(afterTabId) : undefined;
        const activeElectronTab = options.electronController?.listTabs(ctx.profile.key).find((tab) => tab.active);
        const afterUrl = afterPage && !afterPage.isClosed() ? afterPage.url() : activeElectronTab?.url || beforeUrl;
        const afterTitle =
          afterPage && !afterPage.isClosed()
            ? await afterPage.title().catch(() => '')
            : activeElectronTab?.title || beforeTitle;
        if (reason === 'login' && afterTabId && afterPage && !afterPage.isClosed() && afterUrl) {
          const afterForms = await probeVisibleSensitiveForms(afterPage);
          const afterSignals = detectPageSignals({
            url: afterUrl,
            title: afterTitle,
            text: '',
            hasPasswordInput: afterForms.hasVisiblePasswordInput,
          });
          if (afterSignals.loginWall) {
            taint.mark(afterTabId, afterUrl);
          }
        }
        return {
          handedOff: true,
          resumed: true,
          profileName: ctx.profile.name,
          profileKey: ctx.profile.key,
          reason,
          note,
          url: afterUrl,
          title: afterTitle,
          revision: rev,
          windowOpened: Boolean(options.electronController),
          hint: 'The user completed the manual step. Call browser_snapshot to observe the updated page before continuing.',
        };
      }

      return {
        handedOff: true,
        profileName: ctx.profile.name,
        profileKey: ctx.profile.key,
        reason,
        note,
        windowOpened: Boolean(options.electronController),
        hint: 'Stop calling mutating browser tools in this turn and inform the user clearly what to finish in the opened TideHand Browser window.',
      };
    }

    return options.lanes.runInLane(
      ctx.profile.key,
      async () => {
        if (mutating) options.lanes.assertNotHeld(ctx.profile.key);
        const sess = await ensureSession(ctx.profile);
        touchSession(sess);

        // 1. Open / Navigate
        if (toolName === 'browser_open' || toolName === 'browser_navigate') {
          const allowlist = effectiveAllowlist(ctx.profile);
          const navCheck = inspectNavigationUrl(String(input.url ?? ''), {
            allowedDomains: allowlist,
            allowLocalhost: true, // F10 approval gate already ran in inspectSensitivity if needed.
          });
          let page: Page;
          let tabId: string;
          if (input.newTab === true) {
            page = await sess.context.newPage();
            tabId = trackPage(sess, page);
            sess.activeTabId = tabId;
          } else {
            const resolved = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
            tabId = resolved.tabId;
            page = resolved.page;
          }

          sess.snapshotRevision++;
          lastRevision = Math.max(lastRevision, sess.snapshotRevision);
          await page.goto(navCheck.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
          await page.waitForTimeout(200).catch(() => {});

          const meta = await page.evaluate(() => ({
            url: location.href,
            title: document.title,
            summary: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 3200),
          }));
          const visibleForms = await probeVisibleSensitiveForms(page);
          const signals = detectPageSignals({
            url: meta.url,
            title: meta.title,
            text: meta.summary,
            hasPasswordInput: visibleForms.hasVisiblePasswordInput,
          });
          return {
            tabId,
            profileName: ctx.profile.name,
            url: meta.url,
            title: meta.title,
            revision: sess.snapshotRevision,
            summary: meta.summary,
            ...(Object.keys(signals).length > 0 ? { signals } : {}),
          };
        }

        // 2. Snapshot (Playwright AI ARIA Snapshot + password redaction + legacy element fallback)
        if (toolName === 'browser_snapshot') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          sess.snapshotRevision++;
          lastRevision = Math.max(lastRevision, sess.snapshotRevision);
          const rev = sess.snapshotRevision;
          const maxChars = typeof input.maxChars === 'number' ? Math.min(MAX_SNAPSHOT_CHARS, input.maxChars) : 16_000;

          // Capture Playwright's native AI ARIA snapshot (crosses shadow DOM and iframes cleanly).
          let aiTree = '';
          try {
            const maybePageAria = page as Page & {
              ariaSnapshot?: (opts?: { mode?: string }) => Promise<string>;
              _snapshotForAI?: () => Promise<{ full?: string } | string>;
            };
            if (typeof maybePageAria.ariaSnapshot === 'function') {
              const rawAria = await maybePageAria.ariaSnapshot({ mode: 'ai' });
              aiTree = rewriteRefsWithRevision(rawAria, rev);
            } else if (typeof maybePageAria._snapshotForAI === 'function') {
              const rawRes = await maybePageAria._snapshotForAI();
              const rawAria = typeof rawRes === 'string' ? rawRes : (rawRes?.full ?? '');
              aiTree = rewriteRefsWithRevision(rawAria, rev);
            } else {
              aiTree = await page.locator(':root').ariaSnapshot();
            }
          } catch {
            try {
              aiTree = await page.locator(':root').ariaSnapshot();
            } catch {
              aiTree = '';
            }
          }

          // Collect bounded redacted text, password redaction check, and legacy selector list.
          const domInfo = await page.evaluate((revNum: number) => {
            const rawText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 10_000);
            const pwdValues: string[] = [];
            const nodes = Array.from(
              document.querySelectorAll(
                'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]',
              ),
            ).slice(0, 80);
            const elements = nodes.map((el, idx) => {
              const ref = `r${revNum}:e${idx + 1}`;
              el.setAttribute('data-tidehand-ref', ref);
              const tag = el.tagName.toLowerCase();
              const role =
                el.getAttribute('role') ||
                (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : 'textbox');
              const type = (el.getAttribute('type') || '').toLowerCase();
              const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
              const isSecret = type === 'password' || ac.startsWith('cc-') || ac.includes('password');
              const idAttr = el.getAttribute('id');
              const nameAttr = el.getAttribute('name');
              const selector = idAttr
                ? `#${CSS.escape(idAttr)}`
                : nameAttr
                  ? `${tag}[name=${JSON.stringify(nameAttr)}]`
                  : `[data-tidehand-ref="${ref}"]`;
              const rawVal = 'value' in el ? String((el as HTMLInputElement).value || '') : undefined;
              if (isSecret && rawVal && rawVal.length >= 2) pwdValues.push(rawVal);
              return {
                ref,
                role,
                tag,
                type: type || undefined,
                selector,
                label: (el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
                  .trim()
                  .slice(0, 120),
                value: isSecret ? '[REDACTED]' : rawVal?.slice(0, 120),
              };
            });
            return {
              url: location.href,
              title: document.title,
              text: rawText,
              elements,
              pwdValues,
            };
          }, rev);

          // Guarantee password values never leak into ARIA tree text either.
          let safeTree = aiTree;
          for (const secretVal of domInfo.pwdValues) {
            if (secretVal) safeTree = safeTree.split(secretVal).join('[REDACTED]');
          }
          const truncated = safeTree.length > maxChars;
          if (truncated) safeTree = safeTree.slice(0, maxChars);

          const visibleForms = await probeVisibleSensitiveForms(page);
          const signals = detectPageSignals({
            url: domInfo.url,
            title: domInfo.title,
            text: domInfo.text,
            hasPasswordInput: visibleForms.hasVisiblePasswordInput,
          });

          return {
            revision: rev,
            tabId,
            profileName: ctx.profile.name,
            url: domInfo.url,
            title: domInfo.title,
            tree: safeTree,
            truncated,
            text: domInfo.text,
            elements: domInfo.elements,
            ...(Object.keys(signals).length > 0 ? { signals } : {}),
          };
        }

        // 3. Interact (`browser_act` + legacy `browser_click` / `browser_type`)
        if (toolName === 'browser_act' || toolName === 'browser_click' || toolName === 'browser_type') {
          const action: BrowserActAction =
            toolName === 'browser_click'
              ? 'click'
              : toolName === 'browser_type'
                ? 'type'
                : (String(input.action ?? '') as BrowserActAction);
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);

          if (action === 'scroll') {
            await ensureBackgroundFocusEmulation(page, focusEmulatedPages);
            const dir = typeof input.direction === 'string' ? input.direction : 'down';
            const amount = typeof input.amount === 'number' ? input.amount : 700;
            await page.evaluate(
              ({ d, amt }) => {
                if (d === 'top') window.scrollTo(0, 0);
                else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
                else window.scrollBy(0, d === 'up' ? -amt : amt);
              },
              { d: dir, amt: amount },
            );
            const pos = await waitTwoAnimationFrames(page).catch(() => ({ scrollX: 0, scrollY: 0 }));
            return {
              ok: true,
              action,
              tabId,
              scrollX: pos.scrollX,
              scrollY: pos.scrollY,
              url: page.url(),
              title: await page.title().catch(() => ''),
            };
          }

          if (action === 'wait') {
            if (typeof input.waitForText === 'string' && input.waitForText.trim()) {
              await page
                .getByText(input.waitForText.trim())
                .first()
                .waitFor({
                  state: 'visible',
                  timeout: typeof input.waitMs === 'number' ? input.waitMs : 5000,
                });
            } else {
              await page.waitForTimeout(typeof input.waitMs === 'number' ? input.waitMs : 1000);
            }
            return { ok: true, action, tabId, url: page.url(), title: await page.title().catch(() => '') };
          }

          if (action === 'press' && !input.ref && !input.selector) {
            await ensureBackgroundFocusEmulation(page, focusEmulatedPages);
            const key = normalizeBrowserKey(String(input.key ?? 'Enter'));
            try {
              await page.keyboard.press(key);
            } catch (err) {
              throw new HostError('BROWSER_ACTION_FAILED', { action, reason: describeBrowserActionError(action, err) });
            }
            await page.waitForTimeout(150);
            return { ok: true, action, key, tabId, url: page.url(), title: await page.title().catch(() => '') };
          }

          const { locator, displayTarget } = await resolveLocator(sess, page, input);
          const probe = await probeElement(locator, page.url());
          if (probe.type === 'password' || probe.autocomplete?.includes('password')) {
            taint.mark(tabId, page.url());
          }

          if (action !== 'hover') {
            await ensureBackgroundFocusEmulation(page, focusEmulatedPages);
          }

          try {
            if (action === 'click') {
              await locator.click({ timeout: ACTION_TIMEOUT_MS });
            } else if (action === 'hover') {
              await locator.hover({ timeout: ACTION_TIMEOUT_MS });
            } else if (action === 'fill') {
              await locator.fill(String(input.text ?? ''), { timeout: ACTION_TIMEOUT_MS });
            } else if (action === 'type') {
              const value = String(input.text ?? '');
              // Use Playwright's trusted fill first for inputs/textareas/contenteditable, fallback to click + keyboard.type.
              try {
                await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
              } catch {
                await locator.click({ timeout: ACTION_TIMEOUT_MS });
                await page.keyboard.type(value, { delay: 12 });
              }
            } else if (action === 'press') {
              await locator.press(normalizeBrowserKey(String(input.key ?? 'Enter')), { timeout: ACTION_TIMEOUT_MS });
            } else if (action === 'select') {
              await locator.selectOption(String(input.value ?? ''), { timeout: ACTION_TIMEOUT_MS });
            } else if (action === 'check') {
              if (input.checked === false) await locator.uncheck({ timeout: ACTION_TIMEOUT_MS });
              else await locator.check({ timeout: ACTION_TIMEOUT_MS });
            } else {
              throw new HostError('INVALID_TOOL_ARGUMENTS', {
                field: 'action',
                reason: `Unsupported browser action: ${action}`,
              });
            }
          } catch (err) {
            if (err instanceof HostError) throw err;
            throw new HostError('BROWSER_ACTION_FAILED', {
              action,
              target: displayTarget,
              reason: describeBrowserActionError(action, err),
            });
          }

          await page.waitForTimeout(150);
          const title = await page.title().catch(() => '');
          return {
            ok: true,
            action,
            target: displayTarget,
            tabId,
            url: page.url(),
            title,
          };
        }

        // 4. Paginated Readable Text (`browser_read`)
        if (toolName === 'browser_read') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const offset = typeof input.offset === 'number' ? input.offset : 0;
          const maxChars = typeof input.maxChars === 'number' ? Math.min(32_000, input.maxChars) : 16_000;
          const extracted = await page.evaluate(() => {
            const root = document.querySelector('main, article, [role="main"]') ?? document.body;
            const text = ((root as HTMLElement | null)?.innerText || root?.textContent || '')
              .replace(/\n{3,}/g, '\n\n')
              .trim();
            return { url: location.href, title: document.title, text };
          });
          const totalChars = extracted.text.length;
          const safeOffset = Math.min(offset, totalChars);
          const end = Math.min(safeOffset + maxChars, totalChars);
          const hasMore = end < totalChars;
          return {
            tabId,
            url: extracted.url,
            title: extracted.title,
            content: extracted.text.slice(safeOffset, end),
            offset: safeOffset,
            endOffset: end,
            totalChars,
            hasMore,
            ...(hasMore ? { nextOffset: end } : {}),
          };
        }

        // 5. Managed Screenshot (`browser_screenshot`)
        if (toolName === 'browser_screenshot') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const fullPage = input.fullPage === true;
          const png = await page.screenshot({ type: 'png', fullPage });
          const title = await page.title().catch(() => '');
          const url = page.url();

          const outDir = join(options.profileRoot, 'browser-screenshots');
          mkdirSync(outDir, { recursive: true, mode: 0o700 });
          const fileName = `browser-shot-${id().slice(0, 8)}.png`;
          const filePath = join(outDir, fileName);
          writeFileSync(filePath, png, { mode: 0o600 });

          const staged = ctx.stageAttachment?.({ name: fileName, mimeType: 'image/png', bytes: png });
          if (staged) ctx.recordDeliverableAttachment?.(staged);
          return {
            tabId,
            url,
            title,
            bytes: png.byteLength,
            path: filePath,
            ...(staged ? { attachmentId: staged.id, attachmentName: staged.name, mimeType: staged.mimeType } : {}),
          };
        }

        // 6. Tabs (`browser_tabs`)
        if (toolName === 'browser_tabs') {
          const action = String(input.action ?? 'list');
          if (action === 'list') {
            const tabs = await Promise.all(
              [...sess.pagesById.entries()]
                .filter(([, p]) => !p.isClosed())
                .map(async ([tid, p]) => ({
                  tabId: tid,
                  url: p.url(),
                  title: await p.title().catch(() => ''),
                  active: tid === sess.activeTabId,
                })),
            );
            return { profileName: ctx.profile.name, tabs };
          }
          if (action === 'new') {
            const page = await sess.context.newPage();
            const tid = trackPage(sess, page);
            sess.activeTabId = tid;
            if (typeof input.url === 'string' && input.url.trim()) {
              const check = inspectNavigationUrl(input.url, {
                allowedDomains: effectiveAllowlist(ctx.profile),
                allowLocalhost: true,
              });
              await page.goto(check.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
            }
            return { tabId: tid, url: page.url(), title: await page.title().catch(() => '') };
          }
          if (action === 'select') {
            const tid = String(input.tabId ?? '');
            const page = sess.pagesById.get(tid);
            if (!page || page.isClosed()) throw new HostError('BROWSER_TAB_NOT_FOUND', { tabId: tid });
            sess.activeTabId = tid;
            await page.bringToFront().catch(() => {});
            return { tabId: tid, url: page.url(), title: await page.title().catch(() => '') };
          }
          if (action === 'close') {
            const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
            await page.close();
            return { closed: true, tabId };
          }
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => null);
          else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded' }).catch(() => null);
          else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded' });
          else throw new HostError('INVALID_TOOL_ARGUMENTS', { field: 'action' });
          sess.snapshotRevision++;
          return {
            action,
            tabId,
            url: page.url(),
            title: await page.title().catch(() => ''),
            revision: sess.snapshotRevision,
          };
        }

        // 7. Dialogs (`browser_dialog`)
        if (toolName === 'browser_dialog') {
          const action = typeof input.action === 'string' ? input.action : 'status';
          if (action === 'configure') {
            sess.nextDialogPolicy = {
              accept: input.accept === true,
              ...(typeof input.promptText === 'string' ? { promptText: input.promptText } : {}),
            };
            return { configured: true, nextDialogPolicy: sess.nextDialogPolicy };
          }
          return { recentDialogs: sess.recentDialogs.slice(-10) };
        }

        // 8. Console & Network Diagnostics (`browser_console_network`)
        if (toolName === 'browser_console_network') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const kind = typeof input.kind === 'string' ? input.kind : 'both';
          const failedOnly = input.failedOnly === true;
          const limit = typeof input.limit === 'number' ? input.limit : 25;
          const tainted = taint.isTainted(tabId, page.url());
          const consoleEntries = (sess.consoleByTab.get(tabId) ?? [])
            .filter((item) => !failedOnly || item.type === 'error' || item.type === 'pageerror')
            .slice(-limit);
          const networkEntries = (sess.networkByTab.get(tabId) ?? [])
            .filter((item) => !failedOnly || item.failed)
            .slice(-limit)
            .map((item) =>
              tainted
                ? {
                    ts: item.ts,
                    method: item.method,
                    status: item.status,
                    failed: item.failed,
                    url: '[REDACTED_TAINTED_ORIGIN]',
                  }
                : item,
            );
          return {
            tabId,
            url: page.url(),
            ...(tainted ? { secretTaintActive: true } : {}),
            ...(kind !== 'network' ? { console: consoleEntries } : {}),
            ...(kind !== 'console' ? { network: networkEntries } : {}),
            ...(sess.recentDownloads.length > 0 ? { downloads: sess.recentDownloads.slice(-10) } : {}),
          };
        }

        // 9. Bounded JS Evaluate (`browser_evaluate`)
        if (toolName === 'browser_evaluate') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const currentUrl = page.url();
          if (taint.isTainted(tabId, currentUrl)) {
            throw new HostError('BROWSER_SECRET_TAINT_BLOCKED', {
              url: currentUrl,
              reason:
                'JavaScript evaluation is blocked on this page after a password or Vault secret entry until navigation leaves this page or the 15-minute protection window expires.',
            });
          }
          scriptedGuard.mark(tabId, currentNavGeneration(tabId));
          const expr = String(input.expression ?? '');
          const value = await page.evaluate((code: string) => {
            // biome-ignore lint/security/noGlobalEval: evaluates user-approved expression in isolated browser page
            return (0, eval)(`(${code})`);
          }, expr);
          const postUrl = page.url();
          const postTitle = await page.title().catch(() => '');
          const visibleForms = await probeVisibleSensitiveForms(page);
          const signals = detectPageSignals({
            url: postUrl,
            title: postTitle,
            text: '',
            hasPasswordInput: visibleForms.hasVisiblePasswordInput,
          });
          const serialized = JSON.stringify(value);
          if (serialized && serialized.length > MAX_EVAL_RESULT_CHARS) {
            return {
              tabId,
              url: postUrl,
              truncated: true,
              preview: serialized.slice(0, MAX_EVAL_RESULT_CHARS),
              totalChars: serialized.length,
              ...(Object.keys(signals).length > 0 ? { signals } : {}),
            };
          }
          return {
            tabId,
            url: postUrl,
            result: value ?? null,
            ...(Object.keys(signals).length > 0 ? { signals } : {}),
          };
        }

        // 10. File Upload (`browser_upload`)
        if (toolName === 'browser_upload') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const rawPaths = Array.isArray(input.paths) ? input.paths.map((p) => String(p)) : [];
          if (rawPaths.length === 0) {
            throw new HostError('INVALID_TOOL_ARGUMENTS', {
              field: 'paths',
              reason: 'Provide at least one file path.',
            });
          }
          if (!ctx.resolveUploadPaths) {
            throw new HostError('WORKSPACE_ACCESS_DENIED', {
              reason: 'Upload path authorization is unavailable in this runtime.',
            });
          }
          const resolvedPaths = await ctx.resolveUploadPaths(rawPaths);
          const { locator, displayTarget } = await resolveLocator(sess, page, input);
          await locator.setInputFiles(resolvedPaths, { timeout: ACTION_TIMEOUT_MS });
          await page.waitForTimeout(150);
          return {
            uploaded: resolvedPaths.map((p) => basename(p)),
            count: resolvedPaths.length,
            target: displayTarget,
            tabId,
            url: page.url(),
            title: await page.title().catch(() => ''),
          };
        }

        // 11. Zero-Plaintext Vault Secret Fill (`browser_fill_secret`)
        if (toolName === 'browser_fill_secret') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const currentUrl = page.url();
          if (scriptedGuard.isScripted(tabId, currentNavGeneration(tabId))) {
            throw new HostError('BROWSER_SCRIPTED_PAGE_SECRET_BLOCKED', {
              url: currentUrl,
              reason:
                'Vault secret injection is blocked on a document where browser_evaluate already ran. Reload or navigate to a fresh page first, or use browser_handoff.',
            });
          }
          const vaultName = typeof input.vaultName === 'string' ? input.vaultName.trim() : '';
          if (!vaultName) {
            throw new HostError('INVALID_TOOL_ARGUMENTS', { field: 'vaultName' });
          }
          if (!ctx.resolveVaultSecret) {
            throw new HostError('VAULT_ENTRY_NOT_FOUND', { name: vaultName });
          }
          const secret = await ctx.resolveVaultSecret(vaultName, currentUrl);
          if (!secret) {
            throw new HostError('VAULT_ENTRY_NOT_FOUND', { name: vaultName });
          }
          const { locator, displayTarget } = await resolveLocator(sess, page, input);
          // Mark tab tainted BEFORE injecting the secret so even an error mid-fill locks out JS eval.
          taint.mark(tabId, page.url());
          await locator.fill(secret.value, { timeout: ACTION_TIMEOUT_MS });
          if (input.submit === true) {
            await locator.press('Enter', { timeout: ACTION_TIMEOUT_MS }).catch(() => {});
          }
          await page.waitForTimeout(150);
          return {
            filled: true,
            vaultName,
            maskedHint: secret.maskedHint,
            secretTaintActive: true,
            target: displayTarget,
            tabId,
            url: page.url(),
            title: await page.title().catch(() => ''),
          };
        }

        // 12. Sandboxed Multi-Step Automation Script (`browser_run_script`)
        if (toolName === 'browser_run_script') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const currentUrl = page.url();
          if (taint.isTainted(tabId, currentUrl)) {
            throw new HostError('BROWSER_SECRET_TAINT_BLOCKED', {
              url: currentUrl,
              reason:
                'Browser scripts are blocked on this page after a password or Vault secret interaction until navigation leaves this page or the 15-minute protection window expires.',
            });
          }
          const scriptCode = typeof input.script === 'string' ? input.script : '';
          const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
          const allowlist = effectiveAllowlist(ctx.profile);
          const allowLocalhost = options.getSettings().allowLocalhost;

          const targetInput = (refOrSelector: string): Data =>
            parseBrowserElementRef(refOrSelector) ? { ref: refOrSelector } : { selector: refOrSelector };

          const runRes = await runSandboxedBrowserScript(
            scriptCode,
            {
              goto: async (url: string) => {
                const check = inspectNavigationUrl(url, { allowedDomains: allowlist, allowLocalhost });
                if (check.sensitive || check.requiresApproval) {
                  throw new HostError('BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED', {
                    action: 'goto',
                    reason: check.reason ?? 'NAVIGATION_REQUIRES_APPROVAL',
                  });
                }
                sess.snapshotRevision++;
                lastRevision = Math.max(lastRevision, sess.snapshotRevision);
                await page.goto(check.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
                return { url: page.url(), title: await page.title().catch(() => ''), revision: sess.snapshotRevision };
              },
              snapshot: async (opts) => {
                sess.snapshotRevision++;
                lastRevision = Math.max(lastRevision, sess.snapshotRevision);
                const rev = sess.snapshotRevision;
                const maxChars = typeof opts?.maxChars === 'number' ? Math.min(12_000, opts.maxChars) : 8_000;
                const domInfo = await page.evaluate((revNum: number) => {
                  const rawText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 6_000);
                  const nodes = Array.from(
                    document.querySelectorAll(
                      'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"]',
                    ),
                  ).slice(0, 60);
                  const elements = nodes.map((el, idx) => {
                    const ref = `r${revNum}:e${idx + 1}`;
                    el.setAttribute('data-tidehand-ref', ref);
                    const tag = el.tagName.toLowerCase();
                    const type = (el.getAttribute('type') || '').toLowerCase();
                    const isSecret =
                      type === 'password' || (el.getAttribute('autocomplete') || '').toLowerCase().includes('password');
                    return {
                      ref,
                      tag,
                      type: type || undefined,
                      label: (el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
                        .trim()
                        .slice(0, 80),
                      value: isSecret
                        ? '[REDACTED]'
                        : 'value' in el
                          ? String((el as HTMLInputElement).value || '').slice(0, 80)
                          : undefined,
                    };
                  });
                  return { url: location.href, title: document.title, text: rawText, elements };
                }, rev);
                return {
                  revision: rev,
                  url: domInfo.url,
                  title: domInfo.title,
                  text: domInfo.text.slice(0, maxChars),
                  elements: domInfo.elements,
                };
              },
              read: async (opts) => {
                const offset = typeof opts?.offset === 'number' ? opts.offset : 0;
                const maxChars = typeof opts?.maxChars === 'number' ? Math.min(16_000, opts.maxChars) : 8_000;
                const extracted = await page.evaluate(() => {
                  const root = document.querySelector('main, article, [role="main"]') ?? document.body;
                  const text = ((root as HTMLElement | null)?.innerText || root?.textContent || '')
                    .replace(/\n{3,}/g, '\n\n')
                    .trim();
                  return { url: location.href, title: document.title, text };
                });
                const end = Math.min(offset + maxChars, extracted.text.length);
                return {
                  url: extracted.url,
                  title: extracted.title,
                  content: extracted.text.slice(offset, end),
                  offset,
                  totalChars: extracted.text.length,
                  hasMore: end < extracted.text.length,
                };
              },
              click: async (refOrSelector: string) => {
                const { locator } = await resolveLocator(sess, page, targetInput(refOrSelector));
                const probe = await probeElement(locator, page.url());
                const verdict = classifyElementSensitivity('click', probe);
                if (verdict.sensitive || verdict.requiresApproval) {
                  throw new HostError('BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED', {
                    action: 'click',
                    reason: verdict.reason ?? 'SENSITIVE_ELEMENT',
                  });
                }
                await locator.click({ timeout: ACTION_TIMEOUT_MS });
                await page.waitForTimeout(100);
                return { ok: true, url: page.url(), title: await page.title().catch(() => '') };
              },
              fill: async (refOrSelector: string, value: string) => {
                const { locator } = await resolveLocator(sess, page, targetInput(refOrSelector));
                const probe = await probeElement(locator, page.url());
                const verdict = classifyElementSensitivity('fill', probe);
                if (verdict.sensitive || verdict.requiresApproval) {
                  throw new HostError('BROWSER_SCRIPT_SENSITIVE_ACTION_BLOCKED', {
                    action: 'fill',
                    reason: verdict.reason ?? 'SENSITIVE_ELEMENT',
                  });
                }
                await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
                await page.waitForTimeout(80);
                return { ok: true, url: page.url() };
              },
              press: async (key: string) => {
                await page.keyboard.press(key);
                await page.waitForTimeout(100);
                return { ok: true, key, url: page.url() };
              },
              scroll: async (direction = 'down', amount = 700) => {
                await page.evaluate(
                  ({ d, amt }) => {
                    if (d === 'top') window.scrollTo(0, 0);
                    else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
                    else window.scrollBy(0, d === 'up' ? -amt : amt);
                  },
                  { d: direction, amt: amount },
                );
                await page.waitForTimeout(100);
                return { ok: true, direction };
              },
              wait: async (ms: number) => {
                await page.waitForTimeout(ms);
                return { ok: true, waitedMs: ms };
              },
              url: async () => page.url(),
              title: async () => page.title().catch(() => ''),
            },
            { timeoutMs, signal: ctx.signal },
          );

          return {
            tabId,
            url: page.url(),
            title: await page.title().catch(() => ''),
            stepsUsed: runRes.stepsUsed,
            logs: runRes.logs,
            result: runRes.result,
            ...(runRes.truncated ? { truncated: true } : {}),
          };
        }

        // 13. Export Page to PDF (`browser_export_pdf`)
        if (toolName === 'browser_export_pdf') {
          const { tabId, page } = await resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
          const landscape = input.landscape === true;
          const printBackground = input.printBackground !== false;
          const format = typeof input.format === 'string' ? input.format : 'A4';
          const paperSizes: Record<string, { w: number; h: number }> = {
            A4: { w: 8.27, h: 11.69 },
            Letter: { w: 8.5, h: 11 },
            Legal: { w: 8.5, h: 14 },
          };
          const paper = paperSizes[format] ?? paperSizes.A4!;

          let pdfBytes: Buffer;
          // Prefer CDP Page.printToPDF so PDF export works identically in Electron WebContentsView
          // AND headed/headless Chromium contexts (Playwright's page.pdf only runs in headless Chromium).
          let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | undefined;
          try {
            cdp = await sess.context.newCDPSession(page);
            const printed = (await cdp.send('Page.printToPDF', {
              landscape,
              printBackground,
              paperWidth: paper.w,
              paperHeight: paper.h,
              preferCSSPageSize: true,
            })) as { data?: string };
            if (!printed?.data) throw new Error('Empty PDF payload');
            pdfBytes = Buffer.from(printed.data, 'base64');
          } catch {
            pdfBytes = await page.pdf({
              format: format as 'A4' | 'Letter' | 'Legal',
              landscape,
              printBackground,
            });
          } finally {
            await cdp?.detach().catch(() => {});
          }

          const title = await page.title().catch(() => '');
          const url = page.url();
          const rawFileName =
            typeof input.fileName === 'string' && input.fileName.trim()
              ? input.fileName.trim()
              : typeof input.filename === 'string' && input.filename.trim()
                ? input.filename.trim()
                : '';
          const rawName = rawFileName ? basename(rawFileName) : `browser-export-${id().slice(0, 8)}.pdf`;
          const cleanName =
            (rawName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_') || `browser-export-${id().slice(0, 8)}`).replace(
              /\.pdf$/i,
              '',
            ) + '.pdf';

          const outDir = join(options.profileRoot, 'browser-exports');
          mkdirSync(outDir, { recursive: true, mode: 0o700 });
          const filePath = join(outDir, `${id().slice(0, 8)}-${cleanName}`);
          writeFileSync(filePath, pdfBytes, { mode: 0o600 });

          const staged = ctx.stageAttachment?.({ name: cleanName, mimeType: 'application/pdf', bytes: pdfBytes });
          if (staged) ctx.recordDeliverableAttachment?.(staged);

          return {
            tabId,
            url,
            title,
            name: cleanName,
            bytes: pdfBytes.byteLength,
            path: filePath,
            ...(staged ? { attachmentId: staged.id, attachmentName: staged.name, mimeType: staged.mimeType } : {}),
          };
        }

        throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
      },
      ctx.signal,
    );
  }

  async function writeProfileCookies(
    profile: ResolvedBrowserProfile,
    cookies: NormalizedImportCookie[],
  ): Promise<{ written: number; refused: number }> {
    if (options.electronController?.writeProfileCookies) {
      return options.electronController.writeProfileCookies(profile, cookies);
    }
    const sess = await ensureSession(profile);
    let written = 0;
    let refused = 0;
    for (const cookie of cookies) {
      try {
        await sess.context.addCookies([
          {
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: cookie.path || '/',
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
            ...(cookie.expires ? { expires: cookie.expires } : {}),
          },
        ]);
        written++;
      } catch {
        refused++;
      }
    }
    return { written, refused };
  }

  async function closeProfileSession(profileKey: string): Promise<void> {
    const sess = sessions.get(profileKey);
    if (!sess) return;
    sess.closed = true;
    sessions.delete(profileKey);
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    if (sess.browser) {
      await sess.browser.close().catch(() => {});
    } else {
      await sess.context.close().catch(() => {});
    }
  }

  async function closeAll(): Promise<void> {
    await Promise.allSettled([...sessions.keys()].map((key) => closeProfileSession(key)));
  }

  return {
    inspectSensitivity,
    executeTool,
    writeProfileCookies,
    bumpRevision,
    closeProfileSession,
    closeAll,
    isProfileRunning: (profileKey: string) =>
      sessions.has(profileKey) || (options.electronController?.countLiveTabs(profileKey) ?? 0) > 0,
    isAnyRunning: () => sessions.size > 0 || Boolean(options.electronController?.activeWindowProfileKey()),
    getSnapshotRevision: () => lastRevision,
  };
}
