import { basename } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { HostError, type Data } from '../../../shared/host';
import { redactText } from '../../diagnostics/redact';
import type { BrowserLaneManager } from '../lanes';
import {
  detectPageSignals,
  inspectNavigationUrl,
  type ScriptedDocumentGuard,
  type SecretTaintTracker,
} from '../safety';
import type { BrowserRunContext, BrowserWindowController, ResolvedBrowserProfile } from '../types';
import { probeVisibleSensitiveForms } from './chromium-detect';
import {
  ACTION_TIMEOUT_MS,
  EVAL_TIMEOUT_MS,
  MAX_EVAL_RESULT_CHARS,
  NAV_TIMEOUT_MS,
  type ProfileRuntimeSession,
} from './session-types';
import { BrowserTimeoutError, withTimeout } from './timeout';

export interface BrowserSecureToolsDeps {
  sessions: Map<string, ProfileRuntimeSession>;
  lanes: BrowserLaneManager;
  electronController: BrowserWindowController | null;
  taint: SecretTaintTracker;
  scriptedGuard: ScriptedDocumentGuard;
  effectiveAllowlist: (profile: ResolvedBrowserProfile) => string[];
  currentNavGeneration: (tabId: string) => number;
  bumpRevision: (profileKey?: string) => number;
  advanceSessionRevision: (sess: ProfileRuntimeSession) => number;
  trackPage: (sess: ProfileRuntimeSession, page: Page) => string;
  resolvePage: (sess: ProfileRuntimeSession, requestedTabId?: string) => Promise<{ tabId: string; page: Page }>;
  resolveLocator: (
    sess: ProfileRuntimeSession,
    page: Page,
    input: Data,
  ) => Promise<{ locator: Locator; displayTarget: string }>;
}

export async function executeBrowserHandoff(
  deps: BrowserSecureToolsDeps,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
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
    typeof input.note === 'string' ? input.note.trim() : 'Please complete the required action in the browser window.';
  const takeover = deps.lanes.setTakeover(ctx.profile.key, true, { by: 'bot', reason, note });
  await deps.electronController?.openWindow(ctx.profile, { focus: true, takeover });

  if (ctx.waitForHandoffResume) {
    const currentSess = deps.sessions.get(ctx.profile.key);
    const currentTabId = currentSess?.activeTabId;
    const currentPage = currentTabId ? currentSess.pagesById.get(currentTabId) : undefined;
    const beforeUrl = currentPage && !currentPage.isClosed() ? currentPage.url() : '';
    const beforeTitle = currentPage && !currentPage.isClosed() ? await currentPage.title().catch(() => '') : '';
    if (reason === 'login' && currentTabId && beforeUrl) {
      deps.taint.mark(currentTabId, beforeUrl);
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
      deps.lanes.setTakeover(ctx.profile.key, false);
    }

    if (outcome === 'cancelled') {
      throw new HostError('BROWSER_HANDOFF_CANCELLED', {
        profileName: ctx.profile.name,
        reason,
      });
    }

    const rev = deps.bumpRevision(ctx.profile.key);
    const afterSess = deps.sessions.get(ctx.profile.key);
    const afterTabId = afterSess?.activeTabId;
    const afterPage = afterTabId ? afterSess.pagesById.get(afterTabId) : undefined;
    const activeElectronTab = deps.electronController?.listTabs(ctx.profile.key).find((tab) => tab.active);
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
        deps.taint.mark(afterTabId, afterUrl);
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
      windowOpened: Boolean(deps.electronController),
      hint: 'The user completed the manual step. Call browser_snapshot to observe the updated page before continuing.',
    };
  }

  return {
    handedOff: true,
    profileName: ctx.profile.name,
    profileKey: ctx.profile.key,
    reason,
    note,
    windowOpened: Boolean(deps.electronController),
    hint: 'Stop calling mutating browser tools in this turn and inform the user clearly what to finish in the opened TideHand Browser window.',
  };
}

export async function executeBrowserNavigate(
  deps: BrowserSecureToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const allowlist = deps.effectiveAllowlist(ctx.profile);
  const navCheck = inspectNavigationUrl(String(input.url ?? ''), {
    allowedDomains: allowlist,
    allowLocalhost: true, // F10 approval gate already ran in inspectSensitivity if needed.
  });
  let page: Page;
  let tabId: string;
  if (input.newTab === true) {
    page = await sess.context.newPage();
    tabId = deps.trackPage(sess, page);
    sess.activeTabId = tabId;
  } else {
    const resolved = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
    tabId = resolved.tabId;
    page = resolved.page;
  }

  deps.advanceSessionRevision(sess);
  await page.goto(navCheck.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
  await page.waitForTimeout(200).catch(() => {});

  const meta = await withTimeout(
    page.evaluate(() => ({
      url: location.href,
      title: document.title,
      summary: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 3200),
    })),
    EVAL_TIMEOUT_MS,
    'browser_navigate_meta',
  ).catch(async () => ({
    url: page.url(),
    title: await withTimeout(page.title(), 3_000, 'browser_navigate_title').catch(() => ''),
    summary: '',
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

export function executeBrowserDialog(sess: ProfileRuntimeSession, input: Data): Data {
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

export async function executeBrowserConsoleNetwork(
  deps: BrowserSecureToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const kind = typeof input.kind === 'string' ? input.kind : 'both';
  const failedOnly = input.failedOnly === true;
  const limit = typeof input.limit === 'number' ? input.limit : 25;
  const tainted = deps.taint.isTainted(tabId, page.url());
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

export async function executeBrowserEvaluate(
  deps: BrowserSecureToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const currentUrl = page.url();
  if (deps.taint.isTainted(tabId, currentUrl)) {
    throw new HostError('BROWSER_SECRET_TAINT_BLOCKED', {
      url: currentUrl,
      reason:
        'JavaScript evaluation is blocked on this page after a password or Vault secret entry until navigation leaves this page or the 15-minute protection window expires.',
    });
  }
  deps.scriptedGuard.mark(tabId, deps.currentNavGeneration(tabId));
  const expr = String(input.expression ?? '');
  let value: unknown;
  try {
    value = await withTimeout(
      page.evaluate((code: string) => {
        // biome-ignore lint/security/noGlobalEval: evaluates user-approved expression in isolated browser page
        return (0, eval)(`(${code})`);
      }, expr),
      EVAL_TIMEOUT_MS,
      'browser_evaluate',
    );
  } catch (err) {
    if (err instanceof BrowserTimeoutError) {
      throw new HostError('BROWSER_ACTION_FAILED', {
        action: 'evaluate',
        reason: err.message,
        timedOut: true,
        timeoutMs: err.timeoutMs,
      });
    }
    if (err instanceof HostError) throw err;
    const rawMsg = err instanceof Error ? err.message : String(err ?? 'JavaScript evaluation failed');
    const firstLine = rawMsg.split(/\r?\n/u)[0]?.trim() || 'JavaScript evaluation failed';
    const isSyntaxError = /SyntaxError/i.test(firstLine);
    throw new HostError('BROWSER_ACTION_FAILED', {
      action: 'evaluate',
      reason: redactText(firstLine, { maxLength: 240 }),
      ...(isSyntaxError ? { hint: 'Pass a single JS expression or an IIFE such as (() => { ... })().' } : {}),
    });
  }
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

export async function executeBrowserUpload(
  deps: BrowserSecureToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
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
  const { locator, displayTarget } = await deps.resolveLocator(sess, page, input);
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

export async function executeBrowserFillSecret(
  deps: BrowserSecureToolsDeps,
  sess: ProfileRuntimeSession,
  input: Data,
  ctx: BrowserRunContext,
): Promise<Data> {
  const { tabId, page } = await deps.resolvePage(sess, typeof input.tabId === 'string' ? input.tabId : undefined);
  const currentUrl = page.url();
  if (deps.scriptedGuard.isScripted(tabId, deps.currentNavGeneration(tabId))) {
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
  const { locator, displayTarget } = await deps.resolveLocator(sess, page, input);
  // Mark tab tainted BEFORE injecting the secret so even an error mid-fill locks out JS eval.
  deps.taint.mark(tabId, page.url());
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
