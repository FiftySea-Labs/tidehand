import { mkdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Browser, BrowserContext, Locator, Page } from 'playwright-core';
import { HostError, type Data } from '../../shared/host';
import { createLogger } from '../diagnostics/logger';
import { id } from '../domains/common';
import type { NormalizedImportCookie } from './cookie-import';
import { releaseBackgroundFocusEmulation, type FocusEmulationSessionMap } from './background-input';
import {
  chromiumBinaryCandidates,
  detectLocalChromiumBinary,
  loadPlaywrightChromium,
  toPlaywrightAriaRef,
} from './driver/chromium-detect';
import {
  executeBrowserExportPdf,
  executeBrowserInteraction,
  executeBrowserRead,
  executeBrowserScreenshot,
  executeBrowserSnapshot,
  executeBrowserTabs,
  type BrowserPageToolsDeps,
} from './driver/page-tools';
import { executeBrowserRunScript, type BrowserScriptBridgeDeps } from './driver/script-bridge';
import {
  executeBrowserConsoleNetwork,
  executeBrowserDialog,
  executeBrowserEvaluate,
  executeBrowserFillSecret,
  executeBrowserHandoff,
  executeBrowserNavigate,
  executeBrowserUpload,
  type BrowserSecureToolsDeps,
} from './driver/secure-tools';
import { inspectBrowserToolSensitivity, type BrowserSensitivityDeps } from './driver/sensitivity';
import {
  ACTION_TIMEOUT_MS,
  IDLE_FALLBACK_TIMEOUT_MS,
  MAX_CONCURRENT_DOWNLOADS,
  MAX_CONSOLE_ENTRIES,
  MAX_DOWNLOAD_BYTES,
  MAX_NETWORK_ENTRIES,
  MAX_RECENT_DOWNLOADS,
  NAV_TIMEOUT_MS,
  NAV_TOOL_EXECUTION_TIMEOUT_MS,
  SESSION_CLOSE_TIMEOUT_MS,
  TOOL_EXECUTION_TIMEOUT_MS,
  type ConsoleLogItem,
  type NetworkLogItem,
  type ProfileRuntimeSession,
} from './driver/session-types';
import { withTimeout } from './driver/timeout';
import type { BrowserLaneManager } from './lanes';
import { buildChromeSpoofUserAgent } from './profiles';
import { ScriptedDocumentGuard, SecretTaintTracker } from './safety';
import { MAX_BROWSER_SCRIPT_TIMEOUT_MS } from './script-runner';
import type { BrowserInspection, BrowserRunContext, BrowserWindowController, ResolvedBrowserProfile } from './types';

export { chromiumBinaryCandidates, detectLocalChromiumBinary };

const driverLog = createLogger('browser:driver', { stream: 'runtime' });

function resolveToolExecutionTimeoutMs(toolName: string, input: Data, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return overrideMs;
  }
  if (toolName === 'browser_open' || toolName === 'browser_navigate' || toolName === 'browser_export_pdf') {
    return NAV_TOOL_EXECUTION_TIMEOUT_MS;
  }
  if (toolName === 'browser_run_script') {
    const requested =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.min(MAX_BROWSER_SCRIPT_TIMEOUT_MS, Math.max(1_000, input.timeoutMs))
        : MAX_BROWSER_SCRIPT_TIMEOUT_MS;
    return requested + 15_000;
  }
  // `browser_act` wait is schema-capped at 10s, well inside the 30s default ceiling.
  return TOOL_EXECUTION_TIMEOUT_MS;
}

export function createPlaywrightBrowserDriver(options: {
  profileRoot: string;
  lanes: BrowserLaneManager;
  electronController: BrowserWindowController | null;
  getSettings: () => { enabled: boolean; headless: boolean; allowLocalhost: boolean; allowedDomains: string[] };
  onActivity?: (profileKey: string) => void;
  toolExecutionTimeoutMs?: number;
  probeTimeoutMs?: number;
}) {
  const sessions = new Map<string, ProfileRuntimeSession>();
  const opening = new Map<string, Promise<ProfileRuntimeSession>>();
  const closing = new Map<string, Promise<void>>();
  const sessionEpochByProfile = new Map<string, number>();
  const focusEmulatedPages: FocusEmulationSessionMap = new WeakMap();
  const taint = new SecretTaintTracker();
  const scriptedGuard = new ScriptedDocumentGuard();
  const navGenerationByTab = new Map<string, number>();
  let lastRevision = 0;

  function currentSessionEpoch(profileKey: string): number {
    return sessionEpochByProfile.get(profileKey) ?? 0;
  }

  function bumpSessionEpoch(profileKey: string): number {
    const next = currentSessionEpoch(profileKey) + 1;
    sessionEpochByProfile.set(profileKey, next);
    return next;
  }

  async function closeResourcesBounded(browser?: Browser, context?: BrowserContext): Promise<void> {
    if (browser) {
      await withTimeout(browser.close(), SESSION_CLOSE_TIMEOUT_MS, 'browser.close').catch(() => {});
    } else if (context) {
      // Non-Electron persistent Chromium needs enough time under load to flush and unlink SingletonLock.
      await withTimeout(context.close(), Math.max(SESSION_CLOSE_TIMEOUT_MS, 5_000), 'context.close').catch(() => {});
    }
  }

  function bumpNavGeneration(tabId: string): number {
    const next = (navGenerationByTab.get(tabId) ?? 0) + 1;
    navGenerationByTab.set(tabId, next);
    scriptedGuard.clear(tabId);
    return next;
  }

  function currentNavGeneration(tabId: string): number {
    return navGenerationByTab.get(tabId) ?? 0;
  }

  function advanceSessionRevision(sess: ProfileRuntimeSession): number {
    sess.snapshotRevision++;
    lastRevision = Math.max(lastRevision, sess.snapshotRevision);
    return sess.snapshotRevision;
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
      void releaseBackgroundFocusEmulation(page, focusEmulatedPages);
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
    // Wait for any in-flight teardown on this profile so persistent Chromium contexts
    // never collide on `SingletonLock`.
    const pendingClose = closing.get(profile.key);
    if (pendingClose) {
      await pendingClose.catch(() => {});
    }
    const existing = sessions.get(profile.key);
    if (existing && !existing.closed) {
      touchSession(existing);
      return existing;
    }
    const inflight = opening.get(profile.key);
    if (inflight) return inflight;

    const epoch = currentSessionEpoch(profile.key);
    const promise = (async (): Promise<ProfileRuntimeSession> => {
      const assertAlive = async (browser?: Browser, context?: BrowserContext) => {
        if (currentSessionEpoch(profile.key) !== epoch) {
          await closeResourcesBounded(browser, context);
          throw new HostError('RUN_CANCELLED');
        }
      };

      const chromium = await loadPlaywrightChromium();
      await assertAlive();
      let browser: Browser | undefined;
      let context: BrowserContext;

      if (options.electronController) {
        const wsUrl = await options.electronController.getCdpEndpoint(profile);
        await assertAlive();
        browser = await chromium.connectOverCDP(wsUrl);
        await assertAlive(browser);
        const ctx = browser.contexts()[0];
        if (!ctx) {
          await closeResourcesBounded(browser);
          throw new HostError('BROWSER_START_FAILED', { reason: 'No Electron browser context exposed by CDP relay.' });
        }
        context = ctx;
      } else {
        const headless = options.getSettings().headless;
        const binary = detectLocalChromiumBinary({ headless });
        const userDataDir = join(
          options.profileRoot,
          profile.persistent ? 'browser-profiles' : 'browser-ephemeral',
          profile.partition.replace(/[^a-zA-Z0-9._-]/g, '_'),
        );
        mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
        context = await chromium.launchPersistentContext(userDataDir, {
          headless,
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
        await assertAlive(undefined, context);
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
      await assertAlive(browser, context);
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

  const pageToolsDeps: BrowserPageToolsDeps = {
    profileRoot: options.profileRoot,
    focusEmulatedPages,
    taint,
    effectiveAllowlist,
    trackPage,
    resolvePage,
    resolveLocator,
    advanceSessionRevision,
  };

  const secureToolsDeps: BrowserSecureToolsDeps = {
    sessions,
    lanes: options.lanes,
    electronController: options.electronController,
    taint,
    scriptedGuard,
    effectiveAllowlist,
    currentNavGeneration,
    bumpRevision,
    advanceSessionRevision,
    trackPage,
    resolvePage,
    resolveLocator,
  };

  function resetProfileSession(
    profileKey: string,
    meta: { toolName: string; reason: 'timeout' | 'abort'; executionTimeoutMs?: number },
  ): void {
    driverLog.warn('Resetting browser CDP session after interrupted tool execution', {
      profileKey,
      toolName: meta.toolName,
      reason: meta.reason,
      ...(meta.executionTimeoutMs !== undefined ? { executionTimeoutMs: meta.executionTimeoutMs } : {}),
    });
    // Detach native Electron debuggers to abort stuck Chromium CDP commands and
    // evict the Playwright CDP session / in-flight opening promise so the next call
    // reconnects cleanly without inheriting wedged state.
    try {
      options.electronController?.detachDebuggers?.(profileKey);
    } catch {
      // Best-effort debugger reset.
    }
    void closeProfileSession(profileKey);
  }

  const sensitivityDeps: BrowserSensitivityDeps = {
    sessions,
    taint,
    scriptedGuard,
    getSettings: options.getSettings,
    effectiveAllowlist,
    currentNavGeneration,
    ensureSession,
    resolvePage,
    resolveLocator,
    ...(options.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
    onProbeInterrupted: (profileKey, reason) => {
      resetProfileSession(profileKey, { toolName: 'inspectSensitivity', reason });
    },
  };

  const scriptBridgeDeps: BrowserScriptBridgeDeps = {
    taint,
    getSettings: options.getSettings,
    effectiveAllowlist,
    resolvePage,
    resolveLocator,
    advanceSessionRevision,
  };

  async function inspectSensitivity(toolName: string, input: Data, ctx: BrowserRunContext): Promise<BrowserInspection> {
    return inspectBrowserToolSensitivity(sensitivityDeps, toolName, input, ctx);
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
      return executeBrowserHandoff(secureToolsDeps, input, ctx);
    }

    const executionTimeoutMs = resolveToolExecutionTimeoutMs(toolName, input, options.toolExecutionTimeoutMs);

    return options.lanes.runInLane(
      ctx.profile.key,
      async () => {
        if (mutating) options.lanes.assertNotHeld(ctx.profile.key);
        const sess = await ensureSession(ctx.profile);
        touchSession(sess);

        if (toolName === 'browser_open' || toolName === 'browser_navigate') {
          return executeBrowserNavigate(secureToolsDeps, sess, input, ctx);
        }
        if (toolName === 'browser_snapshot') {
          return executeBrowserSnapshot(pageToolsDeps, sess, input, ctx);
        }
        if (toolName === 'browser_act' || toolName === 'browser_click' || toolName === 'browser_type') {
          return executeBrowserInteraction(pageToolsDeps, sess, toolName, input);
        }
        if (toolName === 'browser_read') {
          return executeBrowserRead(pageToolsDeps, sess, input);
        }
        if (toolName === 'browser_screenshot') {
          return executeBrowserScreenshot(pageToolsDeps, sess, input, ctx);
        }
        if (toolName === 'browser_tabs') {
          return executeBrowserTabs(pageToolsDeps, sess, input, ctx);
        }
        if (toolName === 'browser_dialog') {
          return executeBrowserDialog(sess, input);
        }
        if (toolName === 'browser_console_network') {
          return executeBrowserConsoleNetwork(secureToolsDeps, sess, input);
        }
        if (toolName === 'browser_evaluate') {
          return executeBrowserEvaluate(secureToolsDeps, sess, input);
        }
        if (toolName === 'browser_upload') {
          return executeBrowserUpload(secureToolsDeps, sess, input, ctx);
        }
        if (toolName === 'browser_fill_secret') {
          return executeBrowserFillSecret(secureToolsDeps, sess, input, ctx);
        }
        if (toolName === 'browser_run_script') {
          return executeBrowserRunScript(scriptBridgeDeps, sess, input, ctx);
        }
        if (toolName === 'browser_export_pdf') {
          return executeBrowserExportPdf(pageToolsDeps, sess, input, ctx);
        }

        throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
      },
      ctx.signal,
      {
        executionTimeoutMs,
        onExecutionTimeout: () => {
          resetProfileSession(ctx.profile.key, {
            toolName,
            reason: 'timeout',
            executionTimeoutMs,
          });
        },
        onAbort: () => {
          resetProfileSession(ctx.profile.key, {
            toolName,
            reason: 'abort',
            executionTimeoutMs,
          });
        },
      },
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
    bumpSessionEpoch(profileKey);
    const abandonedOpening = opening.get(profileKey);
    opening.delete(profileKey);
    const sess = sessions.get(profileKey);
    if (sess) {
      sess.closed = true;
      sessions.delete(profileKey);
      if (sess.idleTimer) clearTimeout(sess.idleTimer);
      for (const tabId of sess.pagesById.keys()) {
        taint.clear(tabId);
        scriptedGuard.clear(tabId);
        navGenerationByTab.delete(tabId);
      }
    }
    const previousClose = closing.get(profileKey);
    const closeTask = (async () => {
      if (previousClose) {
        await previousClose.catch(() => {});
      }
      if (sess) {
        await closeResourcesBounded(sess.browser, sess.context);
      }
      if (!options.electronController && abandonedOpening) {
        // Wait for an invalidated non-Electron persistent launch to finish self-closing and unlink SingletonLock.
        await withTimeout(
          abandonedOpening.then(
            () => {},
            () => {},
          ),
          Math.max(SESSION_CLOSE_TIMEOUT_MS, 15_000),
          'abandonedOpening.close',
        ).catch(() => {});
      }
    })();
    closing.set(profileKey, closeTask);
    try {
      await closeTask;
    } finally {
      if (closing.get(profileKey) === closeTask) {
        closing.delete(profileKey);
      }
      if (profileKey.startsWith('ephemeral:') && !sessions.has(profileKey) && !opening.has(profileKey)) {
        sessionEpochByProfile.delete(profileKey);
        options.lanes.clearProfile(profileKey);
        await options.electronController?.destroyProfile(profileKey).catch(() => {});
      }
    }
  }

  async function closeAll(): Promise<void> {
    const keys = new Set([...sessions.keys(), ...opening.keys()]);
    await Promise.allSettled([...keys].map((key) => closeProfileSession(key)));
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
